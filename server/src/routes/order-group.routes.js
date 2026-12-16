/**
 * ============================================================
 * ORDER GROUP ROUTES - Bank-Grade Order API
 * ============================================================
 * 
 * Endpoints for the new batch-aware order system:
 * 
 * POST   /api/order-groups          - Create order (single or batch)
 * GET    /api/order-groups          - Get user's orders (paginated)
 * GET    /api/order-groups/:id      - Get order details
 * POST   /api/order-groups/:id/cancel - Cancel order
 * 
 * Admin endpoints:
 * GET    /api/admin/order-groups          - Get all orders
 * GET    /api/admin/order-groups/:id      - Get order details (admin view)
 * POST   /api/admin/order-groups/:id/process - Manually process order
 * POST   /api/admin/order-groups/:id/release - Release DUPLICATE_HOLD order for processing
 * POST   /api/admin/order-groups/:id/reject  - Reject DUPLICATE_HOLD order and refund
 */

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { authenticate, authorize } = require('../middleware/auth');
const orderGroupService = require('../services/order-group.service');
const walletService = require('../services/wallet.service');
const prisma = require('../lib/prisma');

// Rate limiter for grouped order creation (prevents rapid automated order spam)
const orderGroupCreationLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 20, // 20 order-group requests per minute per user
  message: { error: 'Too many orders created. Please wait a moment before trying again.', code: 'RATE_LIMITED' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || req.ip
});

// ============================================================
// CLIENT ROUTES
// ============================================================

/**
 * POST /api/order-groups
 * Create a new order (single or batch)
 * 
 * Body:
 * {
 *   items: [
 *     { bundleId: "uuid", recipientPhone: "0551234567", quantity: 1 },
 *     { bundleId: "uuid", recipientPhone: "0241234567", quantity: 1 }
 *   ],
 *   idempotencyKey: "unique-key-from-client" (optional but recommended)
 * }
 */
router.post('/', authenticate, orderGroupCreationLimiter, async (req, res, next) => {
  try {
    const { items, idempotencyKey } = req.body;
    const userId = req.user.id;
    const tenantId = req.user.tenantId;

    // Validate items
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        error: 'At least one order item is required',
        code: 'INVALID_REQUEST'
      });
    }

    // Validate each item
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== 'object') {
        return res.status(400).json({
          error: `Item ${i + 1}: must be an object`,
          code: 'INVALID_ITEM'
        });
      }
      if (!item.bundleId) {
        return res.status(400).json({
          error: `Item ${i + 1}: bundleId is required`,
          code: 'INVALID_ITEM'
        });
      }
      if (!item.recipientPhone) {
        return res.status(400).json({
          error: `Item ${i + 1}: recipientPhone is required`,
          code: 'INVALID_ITEM'
        });
      }
      if (orderGroupService.parsePositiveOrderQuantity(item.quantity) === null) {
        return res.status(400).json({
          error: `Item ${i + 1}: quantity must be a positive integer`,
          code: 'INVALID_QUANTITY'
        });
      }
    }

    // Create order
    const result = await orderGroupService.createOrder({
      userId,
      tenantId,
      items,
      idempotencyKey: idempotencyKey || `${userId}-${Date.now()}`
    });

    if (result.duplicate) {
      return res.status(200).json({
        message: 'Order already exists (duplicate request)',
        duplicate: true,
        order: {
          orderId: result.orderGroup.displayId,
          itemCount: result.orderGroup.itemCount,
          totalAmount: result.orderGroup.totalAmount,
          status: result.orderGroup.summaryStatus
        }
      });
    }

    // Check if order is held for duplicate review - don't auto-process
    if (result.duplicateHold) {
      return res.status(201).json({
        message: result.message,
        duplicateHold: true,
        duplicateInfo: result.duplicateInfo,
        order: {
          orderId: result.orderGroup.displayId,
          itemCount: result.orderGroup.itemCount,
          isBatch: result.orderGroup.itemCount > 1,
          totalAmount: result.orderGroup.totalAmount,
          status: 'DUPLICATE_HOLD',
          items: result.orderGroup.items.map(item => ({
            itemNumber: item.itemIndex,
            reference: item.reference,
            bundle: item.bundleName,
            recipientPhone: item.recipientPhone,
            totalPrice: item.totalPrice
          }))
        }
      });
    }

    // Auto-process order via API inline (not setImmediate) so errors are caught
    let processResult = null;
    try {
      processResult = await orderGroupService.processOrderItems(result.orderGroup.id);
    } catch (err) {
      console.error(`[OrderGroup] Auto-process error:`, err.message);
    }

    res.status(201).json({
      message: result.message,
      order: {
        orderId: result.orderGroup.displayId,
        itemCount: result.orderGroup.itemCount,
        isBatch: result.orderGroup.itemCount > 1,
        totalAmount: result.orderGroup.totalAmount,
        status: processResult?.processed > 0 ? 'PROCESSING' : 'PENDING',
        items: result.orderGroup.items.map(item => ({
          itemNumber: item.itemIndex,
          reference: item.reference,
          bundle: item.bundleName,
          recipientPhone: item.recipientPhone,
          totalPrice: item.totalPrice
        }))
      }
    });

  } catch (error) {
    // Handle specific errors
    if (error.message.startsWith('INSUFFICIENT_BALANCE')) {
      const [, required, available] = error.message.split(':');
      return res.status(400).json({
        error: 'Insufficient wallet balance',
        code: 'INSUFFICIENT_BALANCE',
        required: parseFloat(required),
        available: parseFloat(available)
      });
    }

    if (error.message === 'WALLET_NOT_FOUND') {
      return res.status(400).json({
        error: 'Wallet not found. Please contact support.',
        code: 'WALLET_NOT_FOUND'
      });
    }

    if (error.message === 'WALLET_FROZEN') {
      return res.status(403).json({
        error: 'Your wallet is frozen. Please contact support.',
        code: 'WALLET_FROZEN'
      });
    }

    if (error.message.startsWith('INVALID_QUANTITY:')) {
      return res.status(400).json({
        error: error.message.slice('INVALID_QUANTITY:'.length),
        code: 'INVALID_QUANTITY'
      });
    }

    if (error.message.startsWith('INVALID_ORDER_AMOUNT:')) {
      return res.status(400).json({
        error: error.message.slice('INVALID_ORDER_AMOUNT:'.length),
        code: 'INVALID_ORDER_AMOUNT'
      });
    }

    if (error.message.includes('not found')) {
      return res.status(404).json({
        error: error.message,
        code: 'NOT_FOUND'
      });
    }

    next(error);
  }
});

/**
 * GET /api/order-groups
 * Get user's orders (paginated)
 * 
 * Query params:
 * - page: number (default 1)
 * - limit: number (default 20, max 100)
 */
router.get('/', authenticate, async (req, res, next) => {
  try {
    const userId = req.user.id;
    const page    = Math.max(1, parseInt(req.query.page)  || 1);
    const limit   = Math.min(1000, Math.max(1, parseInt(req.query.limit) || 20));
    const search  = req.query.search  || '';
    const status  = req.query.status  || '';
    const network = req.query.network || '';
    const dateFrom = req.query.dateFrom || '';
    const dateTo   = req.query.dateTo   || '';

    const result = await orderGroupService.getOrdersForClient(userId, { page, limit, search, status, network, dateFrom, dateTo });

    res.json({
      orders: result.orders,
      pagination: result.pagination
    });

  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/order-groups/last-delivery
 * Get the last 5 completed deliveries across the entire tenant (for live ticker)
 */
router.get('/last-delivery', authenticate, async (req, res, next) => {
  try {
    const tenantId = req.user.tenantId;

    // Find the 5 most recently completed MTN OrderItems in the tenant
    const lastItems = await prisma.orderItem.findMany({
      where: {
        status: 'COMPLETED',
        orderGroup: { tenantId: tenantId || undefined },
        bundle: { network: 'MTN' }
      },
      orderBy: { updatedAt: 'desc' },
      take: 5,
      include: {
        bundle: { select: { name: true, network: true, dataAmount: true } },
        orderGroup: { select: { displayId: true, createdAt: true } }
      }
    });

    if (!lastItems.length) {
      return res.json({ deliveries: [] });
    }

    res.json({
      deliveries: lastItems.map(item => ({
        orderId: item.orderGroup?.displayId || item.reference,
        recipientPhone: item.recipientPhone,
        bundle: item.bundle?.name || 'Unknown',
        network: item.bundle?.network || 'MTN',
        dataAmount: item.bundle?.dataAmount || '',
        deliveredAt: item.updatedAt,
        createdAt: item.orderGroup?.createdAt || item.createdAt
      }))
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/order-groups/:id
 * Get single order details
 */
router.get('/:id', authenticate, async (req, res, next) => {
  try {
    const userId = req.user.id;
    const orderId = req.params.id;

    const order = await orderGroupService.getOrderForClient(orderId, userId);

    if (!order) {
      return res.status(404).json({
        error: 'Order not found',
        code: 'NOT_FOUND'
      });
    }

    res.json({ order });

  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/order-groups/:id/cancel
 * Cancel an order (only if all items are PENDING)
 */
router.post('/:id/cancel', authenticate, async (req, res, next) => {
  try {
    const userId = req.user.id;
    const orderId = req.params.id;

    const result = await orderGroupService.cancelOrder(orderId, userId);

    res.json(result);

  } catch (error) {
    if (error.message.includes('not found')) {
      return res.status(404).json({
        error: error.message,
        code: 'NOT_FOUND'
      });
    }

    if (error.message.includes('Cannot cancel')) {
      return res.status(400).json({
        error: error.message,
        code: 'CANNOT_CANCEL'
      });
    }

    next(error);
  }
});

/**
 * POST /api/order-groups/:id/release
 * Agent self-service: release their own DUPLICATE_HOLD order ("Proceed anyway")
 */
router.post('/:id/release', authenticate, async (req, res, next) => {
  try {
    const userId  = req.user.id;
    const orderId = req.params.id;

    const orderGroup = await prisma.orderGroup.findFirst({
      where: { OR: [{ id: orderId }, { displayId: orderId }] },
      include: { items: true }
    });

    if (!orderGroup) return res.status(404).json({ error: 'Order not found', code: 'NOT_FOUND' });
    if (orderGroup.userId !== userId) return res.status(403).json({ error: 'Access denied', code: 'FORBIDDEN' });
    if (orderGroup.status !== 'DUPLICATE_HOLD') {
      return res.status(400).json({ error: `Order is not on hold. Current status: ${orderGroup.status}`, code: 'INVALID_STATUS' });
    }

    const claimed = await prisma.$transaction(async (tx) => {
      const updatedGroup = await tx.orderGroup.updateMany({
        where: { id: orderGroup.id, userId, status: 'DUPLICATE_HOLD' },
        data: { status: 'PENDING', summaryStatus: 'PENDING' }
      });
      if (updatedGroup.count === 0) return false;

      await tx.orderItem.updateMany({
        where: { orderGroupId: orderGroup.id, status: 'DUPLICATE_HOLD' },
        data: { status: 'PENDING' }
      });
      return true;
    });

    if (!claimed) {
      return res.status(409).json({
        error: 'Order is no longer on hold',
        code: 'INVALID_STATUS'
      });
    }

    console.log(`[Agent] Released DUPLICATE_HOLD order ${orderGroup.displayId} by owner ${req.user.email}`);

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        tenantId: orderGroup.tenantId,
        action: 'ORDER_DUPLICATE_RELEASE',
        entityType: 'OrderGroup',
        entityId: orderGroup.id,
        newValues: { displayId: orderGroup.displayId, releasedBy: req.user.email, source: 'agent-self-service' }
      }
    });

    const result = await orderGroupService.processOrderItems(orderGroup.id);

    res.json({
      message: `Order ${orderGroup.displayId} released and processing started`,
      orderId: orderGroup.displayId,
      processed: result.processed,
      success: result.success,
      failed: result.failed
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/order-groups/:id/reject
 * Agent self-service: cancel their own DUPLICATE_HOLD order and get a refund ("Cancel & refund me")
 */
router.post('/:id/reject', authenticate, async (req, res, next) => {
  try {
    const userId  = req.user.id;
    const orderId = req.params.id;

    const orderGroup = await prisma.orderGroup.findFirst({
      where: { OR: [{ id: orderId }, { displayId: orderId }] },
      include: { items: true }
    });

    if (!orderGroup) return res.status(404).json({ error: 'Order not found', code: 'NOT_FOUND' });
    if (orderGroup.userId !== userId) return res.status(403).json({ error: 'Access denied', code: 'FORBIDDEN' });
    if (orderGroup.status !== 'DUPLICATE_HOLD') {
      return res.status(400).json({ error: `Order is not on hold. Current status: ${orderGroup.status}`, code: 'INVALID_STATUS' });
    }

    // Atomically transition DUPLICATE_HOLD -> CANCELLED before issuing any refund
    const claimed = await prisma.$transaction(async (tx) => {
      const updatedGroup = await tx.orderGroup.updateMany({
        where: { id: orderGroup.id, userId, status: 'DUPLICATE_HOLD' },
        data: { status: 'CANCELLED', summaryStatus: 'CANCELLED' }
      });
      if (updatedGroup.count === 0) return false;

      await tx.orderItem.updateMany({
        where: { orderGroupId: orderGroup.id, status: 'DUPLICATE_HOLD' },
        data: { status: 'CANCELLED' }
      });
      return true;
    });

    if (!claimed) {
      return res.status(409).json({
        error: 'Order is no longer on hold',
        code: 'INVALID_STATUS'
      });
    }

    let refunded = false;
    if (orderGroup.walletDeducted && Number.isFinite(orderGroup.totalAmount) && orderGroup.totalAmount > 0) {
      try {
        await walletService.creditWallet(
          orderGroup.userId,
          orderGroup.totalAmount,
          `Duplicate order refund - ${orderGroup.displayId} (cancelled by agent)`,
          `REFUND-${orderGroup.displayId}`,
          { entryType: 'REFUND', orderId: orderGroup.id }
        );
        refunded = true;
      } catch (refundErr) {
        if (refundErr.message === 'Duplicate transaction reference') {
          refunded = true;
        } else {
          console.error(`[Agent] Failed to refund order ${orderGroup.displayId}:`, refundErr.message);
        }
      }
    }

    console.log(`[Agent] Cancelled DUPLICATE_HOLD order ${orderGroup.displayId} by owner ${req.user.email}`);

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        tenantId: orderGroup.tenantId,
        action: 'ORDER_DUPLICATE_REJECT',
        entityType: 'OrderGroup',
        entityId: orderGroup.id,
        newValues: { displayId: orderGroup.displayId, cancelledBy: req.user.email, source: 'agent-self-service', refundAmount: refunded ? orderGroup.totalAmount : 0 }
      }
    });

    res.json({
      message: `Order ${orderGroup.displayId} cancelled and ${refunded ? 'refunded' : 'not refunded (wallet was not deducted)'}`,
      orderId: orderGroup.displayId,
      refunded,
      refundAmount: refunded ? orderGroup.totalAmount : 0
    });
  } catch (error) {
    next(error);
  }
});

// ============================================================
// ADMIN ROUTES
// ============================================================

/**
 * GET /api/admin/order-groups
 * Get all orders (admin) - Returns flat list compatible with admin dashboard
 * Combines OrderGroup items with legacy Order table
 */
router.get('/admin/all', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    // Hard cap at 5 000 rows — loading 50 k+ records with nested relations causes OOM
    const limit = Math.max(1, Math.min(parseInt(req.query.limit) || 500, 5000));
    const compact = req.query.compact === 'true';

    // Server-side filters
    const dateParam  = req.query.date     || '';   // YYYY-MM-DD  (single day)
    const dateFrom   = req.query.dateFrom || '';   // YYYY-MM-DD  (range start)
    const dateTo     = req.query.dateTo   || '';   // YYYY-MM-DD  (range end)
    const status     = (req.query.status  || '').toUpperCase();  // normalise to DB enum case
    const network    = req.query.network  || '';
    const phone      = req.query.phone    || '';
    const search     = req.query.search   || '';   // agent code / name / order no

    // Build date range filter (single date takes priority over range).
    // When NO date filter is provided at all, default to the last 7 days so we
    // never accidentally load the entire order history into memory.
    // EXCEPTION: if a search term is provided, skip the date filter entirely so
    // searching by order ID always finds the order regardless of when it was placed.
    const dateWhere = {};
    if (search) {
      // No date restriction when searching — order could be any age
    } else if (dateParam) {
      const start = new Date(dateParam + 'T00:00:00.000Z');
      const end   = new Date(dateParam + 'T23:59:59.999Z');
      dateWhere.createdAt = { gte: start, lte: end };
    } else if (dateFrom || dateTo) {
      dateWhere.createdAt = {};
      if (dateFrom) dateWhere.createdAt.gte = new Date(dateFrom + 'T00:00:00.000Z');
      if (dateTo)   dateWhere.createdAt.lte = new Date(dateTo   + 'T23:59:59.999Z');
    } else {
      // Safety default: last 7 days
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      sevenDaysAgo.setUTCHours(0, 0, 0, 0);
      dateWhere.createdAt = { gte: sevenDaysAgo };
    }

    // Build OrderGroup where clause
    const ogWhere = { ...dateWhere };
    if (search) {
      ogWhere.OR = [
        { displayId:  { contains: search, mode: 'insensitive' } },
        { user: { name:      { contains: search, mode: 'insensitive' } } },
        { user: { agentCode: { contains: search, mode: 'insensitive' } } },
        { items: { some: { recipientPhone: { contains: search } } } }
      ];
    }

    // Build legacy Order where clause
    const orderWhere = { ...dateWhere };
    if (status)  orderWhere.status = status;
    if (phone)   orderWhere.recipientPhone = { contains: phone };
    if (network) orderWhere.bundle = { network: { contains: network, mode: 'insensitive' } };
    if (search)  {
      orderWhere.OR = [
        { reference:  { contains: search, mode: 'insensitive' } },
        { user: { name:      { contains: search, mode: 'insensitive' } } },
        { user: { agentCode: { contains: search, mode: 'insensitive' } } },
        { recipientPhone: { contains: search } }
      ];
    }

    console.log(`[OrderGroup] Admin fetching orders (limit: ${limit}, date: ${dateParam || dateFrom && `${dateFrom}→${dateTo}` || 'all'}, status: ${status || 'all'}, network: ${network || 'all'})`);

    // Fetch both OrderGroups AND legacy Orders
    const [orderGroups, legacyOrders] = await Promise.all([
      prisma.orderGroup.findMany({
        where: ogWhere,
        include: {
          user: {
            select: { id: true, name: true, email: true, phone: true, role: true, agentCode: true }
          },
          items: {
            ...(status ? { where: { status } } : {}),
            include: {
              bundle: {
                select: { id: true, name: true, network: true, dataAmount: true }
              }
            },
            orderBy: { itemIndex: 'asc' }
          }
        },
        orderBy: { createdAt: 'desc' },
        take: limit
      }),
      // Fetch legacy orders
      prisma.order.findMany({
        where: orderWhere,
        include: {
          user: {
            select: { id: true, name: true, email: true, phone: true, role: true, agentCode: true }
          },
          bundle: {
            select: { id: true, name: true, network: true, dataAmount: true }
          }
        },
        orderBy: { createdAt: 'desc' },
        take: limit
      })
    ]);
    
    console.log(`[OrderGroup] Fetched ${orderGroups.length} order groups, ${legacyOrders.length} legacy orders`);

    // Flatten OrderGroups into individual order items for dashboard compatibility
    const orders = [];
    
    // Track displayIds from OrderGroups to avoid duplicates
    const orderGroupDisplayIds = new Set();
    
    // Add OrderGroup items
    orderGroups.forEach(group => {
      if (group.displayId) {
        orderGroupDisplayIds.add(group.displayId);
      }
      group.items.forEach(item => {
        orders.push({
          // Use item ID as primary ID for dashboard
          id: item.id,
          orderGroupId: group.id,
          displayId: group.displayId,
          reference: item.reference,
          
          // Customer info
          userId: group.userId,
          user: group.user,
          customerName: group.user?.name || 'N/A',
          customerEmail: group.user?.email || 'N/A',
          customerPhone: group.user?.phone || 'N/A',
          
          // Bundle info (compatible with old format)
          bundleId: item.bundleId,
          bundle: item.bundle ? {
            id: item.bundle.id,
            name: item.bundle.name,
            network: item.bundle.network,
            dataAmount: item.bundle.dataAmount
          } : null,
          network: item.bundle?.network || 'MTN',
          dataAmount: item.bundle?.dataAmount || '1GB',
          
          // Order details
          recipientPhone: item.recipientPhone,
          phone: item.recipientPhone,
          quantity: 1,
          totalPrice: item.totalPrice || item.unitPrice || 0,
          total: item.totalPrice || item.unitPrice || 0,
          status: item.status,
          
          // Timestamps
          createdAt: group.createdAt,
          updatedAt: group.updatedAt,
          
          // Additional fields for display
          isBatchItem: group.itemCount > 1,
          batchSize: group.itemCount,
          failureReason: item.failureReason,
          externalReference: item.externalReference,
          isLegacy: false
        });
      });
    });

    // Add legacy orders (skip if already in OrderGroup to avoid duplicates)
    legacyOrders.forEach(order => {
      // Skip if this order's reference matches an OrderGroup displayId (duplicate)
      if (order.reference && orderGroupDisplayIds.has(order.reference)) {
        return; // Skip duplicate
      }
      
      orders.push({
        id: order.id,
        orderGroupId: null,
        displayId: order.reference,
        reference: order.reference,
        
        // Customer info
        userId: order.userId,
        user: order.user,
        customerName: order.user?.name || 'N/A',
        customerEmail: order.user?.email || 'N/A',
        customerPhone: order.user?.phone || 'N/A',
        
        // Bundle info
        bundleId: order.bundleId,
        bundle: order.bundle ? {
          id: order.bundle.id,
          name: order.bundle.name,
          network: order.bundle.network,
          dataAmount: order.bundle.dataAmount
        } : null,
        network: order.bundle?.network || 'MTN',
        dataAmount: order.bundle?.dataAmount || '1GB',
        
        // Order details
        recipientPhone: order.recipientPhone,
        phone: order.recipientPhone,
        quantity: order.quantity || 1,
        totalPrice: order.totalPrice || 0,
        total: order.totalPrice || 0,
        status: order.status,
        
        // Timestamps
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        
        // Additional fields
        isBatchItem: false,
        batchSize: 1,
        failureReason: order.failureReason,
        externalReference: order.externalReference,
        isLegacy: true
      });
    });

    // Sort all orders by date (newest first) and apply limit
    orders.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const limitedOrders = orders.slice(0, limit);

    res.json({
      orders: limitedOrders,
      total: limitedOrders.length,
      filtered: !!(dateParam || status || network || phone || search)
    });

  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/admin/order-groups/:id
 * Get order details (admin view)
 */
router.get('/admin/:id', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const orderId = req.params.id;
    const order = await orderGroupService.getOrderForAdmin(orderId);

    if (!order) {
      return res.status(404).json({
        error: 'Order not found',
        code: 'NOT_FOUND'
      });
    }

    res.json({ order });

  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/order-groups/:id/process
 * Manually process order items (admin)
 */
router.post('/admin/:id/process', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const orderId = req.params.id;

    // Get order group
    const orderGroup = await prisma.orderGroup.findFirst({
      where: {
        OR: [
          { id: orderId },
          { displayId: orderId }
        ]
      }
    });

    if (!orderGroup) {
      return res.status(404).json({
        error: 'Order not found',
        code: 'NOT_FOUND'
      });
    }

    const result = await orderGroupService.processOrderItems(orderGroup.id);

    res.json({
      message: `Processed ${result.processed} items`,
      ...result
    });

  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/order-groups/:id/release
 * Release a DUPLICATE_HOLD order for processing (admin)
 * Changes status from DUPLICATE_HOLD to PENDING and triggers processing
 */
router.post('/admin/:id/release', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const orderId = req.params.id;

    // Get order group
    const orderGroup = await prisma.orderGroup.findFirst({
      where: {
        OR: [
          { id: orderId },
          { displayId: orderId }
        ]
      },
      include: {
        items: true
      }
    });

    if (!orderGroup) {
      return res.status(404).json({
        error: 'Order not found',
        code: 'NOT_FOUND'
      });
    }

    // Check if order is in DUPLICATE_HOLD status
    if (orderGroup.status !== 'DUPLICATE_HOLD') {
      return res.status(400).json({
        error: `Order is not on hold. Current status: ${orderGroup.status}`,
        code: 'INVALID_STATUS'
      });
    }

    // Update order group status to PENDING
    await prisma.orderGroup.update({
      where: { id: orderGroup.id },
      data: {
        status: 'PENDING',
        summaryStatus: 'PENDING'
      }
    });

    // Update all items to PENDING
    await prisma.orderItem.updateMany({
      where: { orderGroupId: orderGroup.id },
      data: { status: 'PENDING' }
    });

    console.log(`[Admin] Released DUPLICATE_HOLD order ${orderGroup.displayId} for processing`);

    // Create audit log
    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        tenantId: orderGroup.tenantId,
        action: 'ORDER_DUPLICATE_RELEASE',
        entityType: 'OrderGroup',
        entityId: orderGroup.id,
        newValues: {
          displayId: orderGroup.displayId,
          releasedBy: req.user.email,
          previousStatus: 'DUPLICATE_HOLD',
          newStatus: 'PENDING'
        }
      }
    });

    // Now process the order
    const result = await orderGroupService.processOrderItems(orderGroup.id);

    res.json({
      message: `Order ${orderGroup.displayId} released and processing started`,
      orderId: orderGroup.displayId,
      processed: result.processed,
      success: result.success,
      failed: result.failed
    });

  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/order-groups/:id/reject
 * Reject a DUPLICATE_HOLD order and refund (admin)
 * Changes status to CANCELLED and refunds wallet
 */
router.post('/admin/:id/reject', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const orderId = req.params.id;
    const { reason } = req.body;

    // Get order group
    const orderGroup = await prisma.orderGroup.findFirst({
      where: {
        OR: [
          { id: orderId },
          { displayId: orderId }
        ]
      },
      include: {
        items: true
      }
    });

    if (!orderGroup) {
      return res.status(404).json({
        error: 'Order not found',
        code: 'NOT_FOUND'
      });
    }

    // Check if order is in DUPLICATE_HOLD status
    if (orderGroup.status !== 'DUPLICATE_HOLD') {
      return res.status(400).json({
        error: `Order is not on hold. Current status: ${orderGroup.status}`,
        code: 'INVALID_STATUS'
      });
    }

    // Refund wallet via walletService (writes to walletLedger, idempotent, always COMPLETED)
    let refunded = false;
    if (orderGroup.walletDeducted) {
      try {
        await walletService.creditWallet(
          orderGroup.userId,
          orderGroup.totalAmount,
          `Duplicate order refund - ${orderGroup.displayId}${reason ? ` (Reason: ${reason})` : ''}`,
          `REFUND-${orderGroup.displayId}`,
          { entryType: 'REFUND', orderId: orderGroup.id }
        );
        refunded = true;
        console.log(`[Admin] Refunded ${orderGroup.totalAmount} for rejected duplicate order ${orderGroup.displayId}`);
      } catch (refundErr) {
        if (refundErr.message === 'Duplicate transaction reference') {
          refunded = true; // Already refunded on a prior call
          console.log(`[Admin] Refund already exists for order ${orderGroup.displayId}`);
        } else {
          console.error(`[Admin] Failed to refund order ${orderGroup.displayId}:`, refundErr.message);
        }
      }
    }

    // Update order group status to CANCELLED
    await prisma.orderGroup.update({
      where: { id: orderGroup.id },
      data: {
        status: 'CANCELLED',
        summaryStatus: 'CANCELLED'
      }
    });

    // Update all items to CANCELLED
    await prisma.orderItem.updateMany({
      where: { orderGroupId: orderGroup.id },
      data: { status: 'CANCELLED' }
    });

    console.log(`[Admin] Rejected DUPLICATE_HOLD order ${orderGroup.displayId}`);

    // Create audit log
    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        tenantId: orderGroup.tenantId,
        action: 'ORDER_DUPLICATE_REJECT',
        entityType: 'OrderGroup',
        entityId: orderGroup.id,
        newValues: {
          displayId: orderGroup.displayId,
          rejectedBy: req.user.email,
          reason: reason || 'Duplicate order',
          refundAmount: refunded ? orderGroup.totalAmount : 0
        }
      }
    });

    res.json({
      message: `Order ${orderGroup.displayId} rejected and ${refunded ? 'refunded' : 'cancelled'}`,
      orderId: orderGroup.displayId,
      refunded: refunded,
      refundAmount: refunded ? orderGroup.totalAmount : 0
    });

  } catch (error) {
    next(error);
  }
});

/**
 * PUT /api/order-groups/admin/item/:itemId/status
 * Update individual order item status (admin)
 * Supports both OrderItem and legacy Order tables
 */
router.put('/admin/item/:itemId/status', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const { itemId } = req.params;
    const { status } = req.body;
    
    // Validate status
    const validStatuses = ['PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        error: `Invalid status. Must be one of: ${validStatuses.join(', ')}`,
        code: 'INVALID_STATUS'
      });
    }
    
    // Try to update OrderItem first
    try {
      const item = await prisma.orderItem.update({
        where: { id: itemId },
        data: { 
          status,
          processedAt: status === 'COMPLETED' ? new Date() : undefined
        },
        include: {
          orderGroup: { select: { displayId: true } }
        }
      });
      
      // SYNC: Update related Order and StorefrontOrder
      // OrderItem reference is like ORD-000013-01, Order reference is ORD-000013
      const orderRef = item.reference?.replace(/-\d+$/, ''); // Remove trailing -01, -02 etc
      if (orderRef) {
        const order = await prisma.order.findFirst({ where: { reference: orderRef } });
        if (order) {
          // Update Order status
          await prisma.order.update({
            where: { id: order.id },
            data: { 
              status,
              processedAt: status === 'COMPLETED' ? new Date() : undefined
            }
          });
          console.log(`[Admin] Synced Order ${order.reference} to ${status}`);
          
          // Update StorefrontOrder if exists
          if (order.storefrontOrderId) {
            await prisma.storefrontOrder.update({
              where: { id: order.storefrontOrderId },
              data: { status }
            });
            console.log(`[Admin] Synced StorefrontOrder ${order.storefrontOrderId} to ${status}`);
            
            // Credit profit when manually completing
            if (status === 'COMPLETED') {
              try {
                const financialOrderService = require('../services/financial-order.service');
                const profitResult = await financialOrderService.creditAgentProfit(order.storefrontOrderId);
                console.log(`[Admin] Status update profit credit:`, profitResult);
              } catch (profitErr) {
                console.error(`[Admin] Status update profit credit failed:`, profitErr.message);
              }
            }
          }
        }
      }
      
      console.log(`[Admin] Updated OrderItem ${itemId} status to ${status}`);
      
      return res.json({
        success: true,
        message: `Item status updated to ${status}`,
        item: {
          id: item.id,
          status: item.status,
          displayId: item.orderGroup.displayId
        }
      });
    } catch (itemError) {
      // If OrderItem not found, try legacy Order table
      if (itemError.code === 'P2025') {
        try {
          const order = await prisma.order.update({
            where: { id: itemId },
            data: { 
              status,
              processedAt: status === 'COMPLETED' ? new Date() : undefined
            }
          });
          
          console.log(`[Admin] Updated legacy Order ${itemId} status to ${status}`);
          
          return res.json({
            success: true,
            message: `Order status updated to ${status}`,
            item: {
              id: order.id,
              status: order.status,
              displayId: order.displayId || order.id.substring(0, 8).toUpperCase()
            }
          });
        } catch (orderError) {
          if (orderError.code === 'P2025') {
            return res.status(404).json({
              error: 'Order not found in either OrderItem or Order table',
              code: 'NOT_FOUND'
            });
          }
          throw orderError;
        }
      }
      throw itemError;
    }
    
  } catch (error) {
    console.error('[Admin] Status update error:', error);
    next(error);
  }
});

/**
 * POST /api/order-groups/admin/item/:itemId/complete
 * Complete individual order item (admin)
 * Supports both new OrderItem (from OrderGroup) and legacy Order records
 */
router.post('/admin/item/:itemId/complete', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const { itemId } = req.params;
    
    // Try to find as OrderItem first (new system)
    let item = await prisma.orderItem.findUnique({
      where: { id: itemId },
      include: {
        orderGroup: {
          include: { items: true }
        }
      }
    });
    
    let isLegacyOrder = false;
    let legacyOrder = null;
    
    // If not found as OrderItem, try legacy Order table
    if (!item) {
      legacyOrder = await prisma.order.findUnique({
        where: { id: itemId }
      });
      
      if (legacyOrder) {
        isLegacyOrder = true;
      }
    }
    
    if (!item && !legacyOrder) {
      return res.status(404).json({
        error: 'Order item not found',
        code: 'NOT_FOUND'
      });
    }
    
    // Handle LEGACY ORDER completion
    if (isLegacyOrder) {
      const prevStatus = legacyOrder.status;
      await prisma.order.update({
        where: { id: itemId },
        data: { 
          status: 'COMPLETED',
          processedAt: new Date()
        }
      });
      
      // Credit storefront profit if completing for the first time
      if (prevStatus !== 'COMPLETED') {
        try {
          const storefrontOrder = await prisma.storefrontOrder.findFirst({ where: { orderId: itemId } });
          if (storefrontOrder) {
            await prisma.storefrontOrder.update({ where: { id: storefrontOrder.id }, data: { status: 'COMPLETED' } });
            const financialOrderService = require('../services/financial-order.service');
            const profitResult = await financialOrderService.creditAgentProfit(storefrontOrder.id);
            console.log(`[Admin] Legacy order profit credit:`, profitResult);
          }
        } catch (profitErr) {
          console.error(`[Admin] Legacy order profit credit failed:`, profitErr.message);
        }
      }
      
      console.log(`[Admin] Completed legacy order ${itemId}`);
      
      return res.json({
        success: true,
        message: 'Order marked as completed'
      });
    }
    
    // Handle NEW OrderItem completion
    await prisma.$transaction(async (tx) => {
      // Update item status
      await tx.orderItem.update({
        where: { id: itemId },
        data: { 
          status: 'COMPLETED',
          processedAt: new Date()
        }
      });
      
      // Update group summary status
      const allItems = item.orderGroup.items;
      const updatedStatuses = allItems.map(i => i.id === itemId ? 'COMPLETED' : i.status);
      
      let newStatus = 'PENDING';
      if (updatedStatuses.every(s => s === 'COMPLETED')) newStatus = 'COMPLETED';
      else if (updatedStatuses.some(s => s === 'COMPLETED' || s === 'PROCESSING')) newStatus = 'PROCESSING';
      else if (updatedStatuses.every(s => s === 'FAILED')) newStatus = 'FAILED';
      else if (updatedStatuses.every(s => s === 'CANCELLED')) newStatus = 'CANCELLED';
      
      await tx.orderGroup.update({
        where: { id: item.orderGroupId },
        data: { 
          summaryStatus: newStatus,
          status: newStatus
        }
      });
    });
    
    console.log(`[Admin] Completed item ${itemId}`);
    
    // Credit storefront profit for the completed item
    try {
      const orderRef = item.reference?.replace(/-\d+$/, '');
      if (orderRef) {
        const order = await prisma.order.findFirst({ where: { reference: orderRef } });
        if (order?.storefrontOrderId) {
          await prisma.storefrontOrder.update({ where: { id: order.storefrontOrderId }, data: { status: 'COMPLETED' } });
          const financialOrderService = require('../services/financial-order.service');
          const profitResult = await financialOrderService.creditAgentProfit(order.storefrontOrderId);
          console.log(`[Admin] Item complete profit credit:`, profitResult);
        }
      }
    } catch (profitErr) {
      console.error(`[Admin] Item complete profit credit failed:`, profitErr.message);
    }
    
    res.json({
      success: true,
      message: 'Order item marked as completed'
    });
    
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/order-groups/admin/item/:itemId/cancel
 * Cancel individual order item and refund (admin)
 * Supports both new OrderItem (from OrderGroup) and legacy Order records
 */
router.post('/admin/item/:itemId/cancel', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const { itemId } = req.params;
    
    // Try to find as OrderItem first (new system)
    let item = await prisma.orderItem.findUnique({
      where: { id: itemId },
      include: {
        orderGroup: {
          include: { 
            user: true,
            items: true // Get all items to check group status
          }
        }
      }
    });
    
    let isLegacyOrder = false;
    let legacyOrder = null;
    
    // If not found as OrderItem, try legacy Order table
    if (!item) {
      legacyOrder = await prisma.order.findUnique({
        where: { id: itemId },
        include: { user: true }
      });
      
      if (legacyOrder) {
        isLegacyOrder = true;
      }
    }
    
    if (!item && !legacyOrder) {
      return res.status(404).json({
        error: 'Order item not found',
        code: 'NOT_FOUND'
      });
    }
    
    // Handle LEGACY ORDER cancellation
    if (isLegacyOrder) {
      if (legacyOrder.status === 'CANCELLED') {
        return res.status(400).json({
          error: 'Order already cancelled',
          code: 'ALREADY_CANCELLED'
        });
      }
      
      if (legacyOrder.status === 'COMPLETED') {
        return res.status(400).json({
          error: 'Cannot cancel completed order',
          code: 'CANNOT_CANCEL_COMPLETED'
        });
      }
      
      const refundAmount = legacyOrder.totalPrice || legacyOrder.unitPrice || 0;
      
      // Cancel the order atomically
      await prisma.order.update({
        where: { id: itemId },
        data: { status: 'CANCELLED' }
      });

      // Sync cancellation down to the storefront customer-facing order, if linked
      if (legacyOrder.storefrontOrderId) {
        try {
          const storefrontOrder = await prisma.storefrontOrder.findUnique({ where: { id: legacyOrder.storefrontOrderId } });
          if (storefrontOrder && storefrontOrder.status !== 'COMPLETED') {
            await prisma.storefrontOrder.update({
              where: { id: legacyOrder.storefrontOrderId },
              data: { status: 'CANCELLED' }
            });
            console.log(`[Admin] Synced StorefrontOrder ${legacyOrder.storefrontOrderId} to CANCELLED`);
          }
        } catch (syncErr) {
          console.error(`[Admin] Failed to sync cancellation to StorefrontOrder for ${legacyOrder.reference}:`, syncErr.message);
        }
      }

      // Refund to wallet via walletService (writes to walletLedger, idempotent)
      if (refundAmount > 0) {
        try {
          await walletService.creditWallet(
            legacyOrder.userId,
            refundAmount,
            `Refund for cancelled order ${legacyOrder.reference}`,
            `REFUND-${legacyOrder.reference}`,
            { entryType: 'REFUND' }
          );
        } catch (refundErr) {
          if (refundErr.message !== 'Duplicate transaction reference') {
            console.error(`[Admin] Refund failed for legacy order ${legacyOrder.reference}:`, refundErr.message);
          }
        }
      }
      
      console.log(`[Admin] Cancelled legacy order ${itemId}, refunded ${refundAmount}`);
      
      return res.json({
        success: true,
        message: `Order cancelled and GHS ${refundAmount.toFixed(2)} refunded`,
        refundAmount
      });
    }
    
    // Handle NEW OrderItem cancellation
    if (item.status === 'CANCELLED') {
      return res.status(400).json({
        error: 'Item already cancelled',
        code: 'ALREADY_CANCELLED'
      });
    }
    
    if (item.status === 'COMPLETED') {
      return res.status(400).json({
        error: 'Cannot cancel completed item',
        code: 'CANNOT_CANCEL_COMPLETED'
      });
    }
    
    const refundAmount = item.totalPrice || item.unitPrice || 0;
    
    // Transaction: Update item + update group status + refund wallet
    await prisma.$transaction(async (tx) => {
      // Update item status
      await tx.orderItem.update({
        where: { id: itemId },
        data: { status: 'CANCELLED' }
      });
      
      // Check if ALL items in the group are now cancelled - update group status
      const allItems = item.orderGroup.items;
      const otherItems = allItems.filter(i => i.id !== itemId);
      const allOthersCancelled = otherItems.every(i => i.status === 'CANCELLED');
      
      if (allOthersCancelled || allItems.length === 1) {
        // All items cancelled, update group status
        await tx.orderGroup.update({
          where: { id: item.orderGroupId },
          data: { 
            status: 'CANCELLED',
            summaryStatus: 'CANCELLED'
          }
        });
      } else {
        // Calculate new summary status
        const remainingStatuses = otherItems.map(i => i.status);
        let newSummary = 'PENDING';
        if (remainingStatuses.every(s => s === 'COMPLETED')) newSummary = 'COMPLETED';
        else if (remainingStatuses.some(s => s === 'COMPLETED' || s === 'PROCESSING')) newSummary = 'PROCESSING';
        else if (remainingStatuses.every(s => s === 'CANCELLED' || s === 'FAILED')) newSummary = 'CANCELLED';
        
        await tx.orderGroup.update({
          where: { id: item.orderGroupId },
          data: { summaryStatus: newSummary }
        });
      }
      
      // Wallet credit is handled after the transaction via walletService
    });

    // Sync cancellation down to the legacy Order + storefront customer-facing order, if linked
    try {
      await orderGroupService.syncLegacyOrderStatus(item, 'CANCELLED');
    } catch (syncErr) {
      console.error(`[Admin] Failed to sync cancellation for item ${item.reference}:`, syncErr.message);
    }

    // Refund to wallet via walletService (writes to walletLedger, idempotent, always COMPLETED)
    if (refundAmount > 0) {
      try {
        await walletService.creditWallet(
          item.orderGroup.userId,
          refundAmount,
          `Refund for cancelled item ${item.reference}`,
          `REFUND-${item.reference}`,
          { entryType: 'REFUND', orderId: item.orderGroupId }
        );
      } catch (refundErr) {
        if (refundErr.message !== 'Duplicate transaction reference') {
          console.error(`[Admin] Refund failed for item ${item.reference}:`, refundErr.message);
        }
      }
    }
    
    console.log(`[Admin] Cancelled item ${itemId}, refunded ${refundAmount}`);
    
    res.json({
      success: true,
      message: `Item cancelled and GHS ${refundAmount.toFixed(2)} refunded`,
      refundAmount
    });
    
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/order-groups/admin/complete-all-processing
 * Complete ALL orders with PROCESSING status (admin)
 * Works with both OrderItem (new system) and legacy Order records
 * Accepts optional date filter to only complete orders from a specific date
 */
router.post('/admin/complete-all-processing', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const { date } = req.body; // Optional date filter (YYYY-MM-DD format)
    
    // Build date filter condition
    let dateCondition = {};
    if (date) {
      const startOfDay = new Date(date + 'T00:00:00.000Z');
      const endOfDay = new Date(date + 'T23:59:59.999Z');
      dateCondition = {
        createdAt: {
          gte: startOfDay,
          lte: endOfDay
        }
      };
      console.log(`[Admin] Completing PROCESSING orders for date: ${date}`);
    }
    
    // Find PROCESSING OrderItems first so we can sync their legacy Order/StorefrontOrder
    // by reference — NOT by assuming the legacy Order's status was already 'PROCESSING'.
    // (Automated fulfillment historically never touched the legacy Order row, so it can
    // still be sitting on PENDING even though the OrderItem is genuinely PROCESSING.)
    const processingItems = await prisma.orderItem.findMany({
      where: { 
        status: 'PROCESSING',
        ...dateCondition
      },
      select: { id: true, reference: true }
    });

    const orderItemsResult = await prisma.orderItem.updateMany({
      where: { id: { in: processingItems.map(i => i.id) } },
      data: { 
        status: 'COMPLETED',
        processedAt: new Date()
      }
    });
    
    // Sync each corresponding legacy Order (by reference) to COMPLETED, regardless of
    // its current status, since it may be stuck on PENDING due to the historical sync gap.
    let legacyOrdersSynced = 0;
    for (const orderItem of processingItems) {
      const orderRef = orderItem.reference?.replace(/-\d+$/, '');
      if (!orderRef) continue;
      const result = await prisma.order.updateMany({
        where: { reference: orderRef, status: { not: 'COMPLETED' } },
        data: { status: 'COMPLETED', processedAt: new Date() }
      });
      legacyOrdersSynced += result.count;
    }

    // Also directly complete any legacy PROCESSING Orders that have no matching OrderItem
    // (older orders processed entirely through the legacy Order table).
    const legacyOrdersResult = await prisma.order.updateMany({
      where: { 
        status: 'PROCESSING',
        ...dateCondition
      },
      data: { 
        status: 'COMPLETED',
        processedAt: new Date()
      }
    });
    
    // Update OrderGroup summaryStatus for affected groups
    const processingGroups = await prisma.orderGroup.findMany({
      where: { 
        summaryStatus: 'PROCESSING',
        ...dateCondition
      },
      include: { items: true }
    });
    
    for (const group of processingGroups) {
      const statuses = group.items.map(i => i.status);
      let newStatus = 'PENDING';
      if (statuses.every(s => s === 'COMPLETED')) newStatus = 'COMPLETED';
      else if (statuses.every(s => s === 'FAILED')) newStatus = 'FAILED';
      else if (statuses.every(s => s === 'CANCELLED')) newStatus = 'CANCELLED';
      else if (statuses.some(s => s === 'COMPLETED' || s === 'PROCESSING')) newStatus = 'PROCESSING';
      
      await prisma.orderGroup.update({
        where: { id: group.id },
        data: { 
          summaryStatus: newStatus,
          status: newStatus
        }
      });
    }
    
    const totalCompleted = orderItemsResult.count + legacyOrdersSynced + legacyOrdersResult.count;
    
    // Credit profits for all newly completed storefront orders
    let profitsCredited = 0;
    try {
      const financialOrderService = require('../services/financial-order.service');
      // Find storefront orders linked to the just-completed orders
      const completedOrders = await prisma.order.findMany({
        where: {
          status: 'COMPLETED',
          storefrontOrderId: { not: null },
          ...dateCondition
        },
        select: { storefrontOrderId: true }
      });
      for (const order of completedOrders) {
        try {
          // Sync storefront order status
          await prisma.storefrontOrder.update({
            where: { id: order.storefrontOrderId },
            data: { status: 'COMPLETED' }
          });
          const result = await financialOrderService.creditAgentProfit(order.storefrontOrderId);
          if (result.credited) profitsCredited++;
        } catch (e) {
          // creditAgentProfit handles duplicates, just log
          console.error(`[Admin] Bulk profit credit failed for ${order.storefrontOrderId}:`, e.message);
        }
      }
      console.log(`[Admin] Credited profits for ${profitsCredited} orders`);
    } catch (profitErr) {
      console.error(`[Admin] Bulk profit credit error:`, profitErr.message);
    }
    
    console.log(`[Admin] Completed ${totalCompleted} processing orders (${orderItemsResult.count} items, ${legacyOrdersSynced} legacy synced-by-reference, ${legacyOrdersResult.count} legacy standalone)${date ? ` for ${date}` : ''}`);
    
    res.json({
      success: true,
      message: `${totalCompleted} order(s) marked as completed${date ? ` for ${date}` : ''}`,
      profitsCredited,
      count: totalCompleted,
      orderItems: orderItemsResult.count,
      legacyOrders: legacyOrdersSynced + legacyOrdersResult.count,
      dateFilter: date || null
    });
    
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/order-groups/admin/reconcile-storefront-orders
 * Repairs orders that got stuck out of sync BEFORE the updateItemStatus()/
 * processOrderItems() fulfillment-sync fix was added — fulfillment shows
 * COMPLETED but the linked StorefrontOrder never got the update, so the
 * storefront page still shows PENDING/FAILED and Paystack profit was never
 * credited.
 *
 * Body: { apply: boolean } — omit or false for a dry-run report only.
 * Safe to call repeatedly — every write is idempotent.
 */
router.post('/admin/reconcile-storefront-orders', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const apply = req.body?.apply === true;
    const orderGroupService = require('../services/order-group.service');
    const report = await orderGroupService.reconcileStorefrontOrders(apply);
    console.log(`[Admin] Reconcile storefront orders (apply=${apply}):`, JSON.stringify({
      storefrontOrdersScanned: report.storefrontOrdersScanned,
      storefrontOrdersStuckCount: report.storefrontOrdersStuck.length,
      legacyOrdersStuckCount: report.legacyOrdersStuck.length,
      storefrontOrdersFixed: report.storefrontOrdersFixed,
      legacyOrdersFixed: report.legacyOrdersFixed,
      profitsCredited: report.profitsCredited
    }));
    res.json({ success: true, ...report });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/order-groups/admin/item/:itemId/retry
 * Retry a FAILED order item that was never received by the provider (MCBIS 404).
 * Resets the item to PENDING and re-queues it for sending.
 */
router.post('/admin/item/:itemId/retry', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const { itemId } = req.params;
    const orderGroupService = require('../services/order-group.service');

    const item = await prisma.orderItem.findUnique({
      where: { id: itemId },
      include: { orderGroup: true }
    });

    if (!item) {
      return res.status(404).json({ error: 'Order item not found' });
    }

    if (item.status !== 'FAILED' && item.status !== 'PENDING') {
      return res.status(400).json({ error: 'Only FAILED or PENDING orders can be retried' });
    }

    // Safety: only allow retry if the item was never confirmed received by provider.
    // externalReference is only set on success, so FAILED/PENDING items with no externalReference
    // are safe to retry (order never made it to the provider).
    const safeToRetry = !item.externalReference;

    if (!safeToRetry) {
      return res.status(400).json({
        error: 'This order cannot be retried — it was confirmed received by the provider. Cancel and refund instead.',
        failureReason: item.failureReason
      });
    }

    // Reset item to PENDING so processOrderItems will pick it up
    await prisma.orderItem.update({
      where: { id: itemId },
      data: {
        status: 'PENDING',
        failureReason: null,
        apiSentAt: null,
        externalReference: null
      }
    });

    // Also reset the parent group status if it was FAILED
    if (item.orderGroup && item.orderGroup.status === 'FAILED') {
      await prisma.orderGroup.update({
        where: { id: item.orderGroup.id },
        data: { status: 'PENDING' }
      });
    }

    // Trigger processing immediately for this item only. A retry of one item
    // must never dispatch other pending items in the same order group.
    try {
      const processResult = await orderGroupService.processOrderItems(item.orderGroup.id, {
        itemIds: [item.id]
      });
      const itemResult = processResult.results.find(result => result.itemId === item.id);

      if (itemResult?.skipped) {
        return res.status(409).json({
          success: false,
          error: itemResult.reason || 'Order was not sent',
          retried: false
        });
      }

      if (!itemResult?.success) {
        return res.status(502).json({
          success: false,
          error: itemResult?.error || 'Provider did not accept the retry',
          retried: false
        });
      }

      return res.json({
        success: true,
        message: `Order sent to ${itemResult.provider}`,
        provider: itemResult.provider,
        externalReference: itemResult.externalReference
      });
    } catch (processErr) {
      console.error('[RetryItem] processOrderItems error:', processErr.message);
      return res.status(500).json({
        success: false,
        error: `Retry could not be processed: ${processErr.message}`,
        retried: false
      });
    }

  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /api/admin/order-groups/:id/delete-duplicate
 * Hard-delete a DUPLICATE_HOLD order with NO refund and NO supplier call (admin)
 */
router.delete('/admin/:id/delete-duplicate', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const orderId = req.params.id;

    const orderGroup = await prisma.orderGroup.findFirst({
      where: {
        OR: [
          { id: orderId },
          { displayId: orderId }
        ]
      },
      include: { items: true }
    });

    if (!orderGroup) {
      // Also try legacy Order table
      const legacyOrder = await prisma.order.findFirst({
        where: {
          OR: [
            { id: orderId },
            { reference: orderId }
          ]
        }
      });

      if (!legacyOrder) {
        return res.status(404).json({ error: 'Order not found', code: 'NOT_FOUND' });
      }

      await prisma.order.delete({ where: { id: legacyOrder.id } });

      console.log(`[Admin] Hard-deleted legacy duplicate order ${orderId} (no refund)`);
      return res.json({ success: true, message: `Order ${orderId} deleted.` });
    }

    // Delete all items in the group
    await prisma.orderItem.deleteMany({ where: { orderGroupId: orderGroup.id } });

    // Delete the order group itself
    await prisma.orderGroup.delete({ where: { id: orderGroup.id } });

    console.log(`[Admin] Hard-deleted duplicate OrderGroup ${orderGroup.displayId} (no refund, no supplier)`);

    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        tenantId: orderGroup.tenantId,
        action: 'ORDER_DUPLICATE_DELETED',
        entityType: 'OrderGroup',
        entityId: orderGroup.id,
        newValues: {
          displayId: orderGroup.displayId,
          deletedBy: req.user.email,
          itemCount: orderGroup.items.length,
          reason: 'Admin hard-delete: no refund, no supplier'
        }
      }
    }).catch(() => {}); // Non-fatal

    res.json({ success: true, message: `Order ${orderGroup.displayId} deleted.` });

  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/order-groups/admin/bulk-complete-by-phone
 * Bulk-complete orders by pasting phone number + data size pairs.
 * Format: one entry per line — "0241234567 5" (phone space dataSize)
 * Matches on recipientPhone + bundle.dataAmount starts-with dataSize.
 * Already-completed/cancelled/failed orders are silently skipped.
 */
router.post('/admin/bulk-complete-by-phone', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const { entries, fromDate, toDate } = req.body;
    if (!entries || typeof entries !== 'string') {
      return res.status(400).json({ error: 'entries field (string) is required' });
    }
    if (!fromDate || !toDate) {
      return res.status(400).json({ error: 'fromDate and toDate are required' });
    }
    const from = new Date(fromDate);
    // toDate is inclusive — advance to end of that day (UTC)
    const to = new Date(toDate);
    to.setUTCDate(to.getUTCDate() + 1);

    // Parse lines: "0241234567 5" or "0241234567\t5" → { phone, dataSize }
    const pairs = entries
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => {
        const parts = line.split(/\s+/);
        if (parts.length < 2) return null;
        return {
          phone: parts[0].trim(),
          dataSize: parts.slice(1).join(' ').trim()
        };
      })
      .filter(Boolean);

    if (pairs.length === 0) {
      return res.status(400).json({ error: 'No valid entries found. Format: one "phone dataSize" per line.' });
    }

    const phones = [...new Set(pairs.map(p => p.phone))];

    // Fetch all non-terminal OrderItems for these phone numbers within date range
    const candidates = await prisma.orderItem.findMany({
      where: {
        recipientPhone: { in: phones },
        status: { notIn: ['COMPLETED', 'CANCELLED', 'FAILED'] },
        createdAt: { gte: from, lt: to }
      },
      include: {
        bundle: { select: { dataAmount: true } },
        orderGroup: { include: { items: { select: { id: true, status: true } } } }
      }
    });

    let completed = 0;
    let skipped = 0;
    const details = [];

    const orderGroupService = require('../services/order-group.service');
    const financialOrderService = require('../services/financial-order.service');

    for (const { phone, dataSize } of pairs) {
      // Find candidates matching this phone + dataSize (dataAmount starts with dataSize, case-insensitive)
      const matches = candidates.filter(item =>
        item.recipientPhone === phone &&
        item.bundle?.dataAmount?.toLowerCase().startsWith(dataSize.toLowerCase())
      );

      if (matches.length === 0) {
        skipped++;
        details.push({ phone, dataSize, result: 'skipped', reason: 'no matching order found' });
        continue;
      }

      for (const item of matches) {
        try {
          // Update OrderItem to COMPLETED
          await prisma.orderItem.update({
            where: { id: item.id },
            data: { status: 'COMPLETED', processedAt: new Date() }
          });

          // Recalculate and update OrderGroup summary status
          const allItems = item.orderGroup.items;
          const updatedStatuses = allItems.map(i => i.id === item.id ? 'COMPLETED' : i.status);
          let newGroupStatus = 'PENDING';
          if (updatedStatuses.every(s => s === 'COMPLETED')) newGroupStatus = 'COMPLETED';
          else if (updatedStatuses.some(s => s === 'COMPLETED' || s === 'PROCESSING')) newGroupStatus = 'PROCESSING';
          else if (updatedStatuses.every(s => s === 'FAILED')) newGroupStatus = 'FAILED';
          else if (updatedStatuses.every(s => s === 'CANCELLED')) newGroupStatus = 'CANCELLED';

          await prisma.orderGroup.update({
            where: { id: item.orderGroupId },
            data: { summaryStatus: newGroupStatus, status: newGroupStatus }
          });

          // Sync to legacy Order + StorefrontOrder + credit profit
          await orderGroupService.syncLegacyOrderStatus(item, 'COMPLETED');

          completed++;
          details.push({ phone, dataSize, result: 'completed', itemId: item.id });
        } catch (itemErr) {
          details.push({ phone, dataSize, result: 'error', reason: itemErr.message, itemId: item.id });
        }
      }
    }

    res.json({
      success: true,
      summary: `${completed} order(s) completed, ${skipped} skipped (no match)`,
      completed,
      skipped,
      details
    });

  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/order-groups/admin/bulk-cancel-refund-by-phone
 * Bulk-cancel orders by pasting phone number + data size pairs, and refund wallet.
 * Format: one entry per line — "0241234567 5" (phone space dataSize)
 * Matches on recipientPhone + bundle.dataAmount starts-with dataSize.
 * Already-completed/cancelled/failed orders are silently skipped.
 */
router.post('/admin/bulk-cancel-refund-by-phone', authenticate, authorize('ADMIN'), async (req, res, next) => {
  try {
    const { entries, fromDate, toDate } = req.body;
    if (!entries || typeof entries !== 'string') {
      return res.status(400).json({ error: 'entries field (string) is required' });
    }
    if (!fromDate || !toDate) {
      return res.status(400).json({ error: 'fromDate and toDate are required' });
    }
    const from = new Date(fromDate);
    const to = new Date(toDate);
    to.setUTCDate(to.getUTCDate() + 1);

    const pairs = entries
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(line => {
        const parts = line.split(/\s+/);
        if (parts.length < 2) return null;
        return {
          phone: parts[0].trim(),
          dataSize: parts.slice(1).join(' ').trim()
        };
      })
      .filter(Boolean);

    if (pairs.length === 0) {
      return res.status(400).json({ error: 'No valid entries found. Format: one "phone dataSize" per line.' });
    }

    const { dryRun } = req.body;
    const phones = [...new Set(pairs.map(p => p.phone))];

    const candidates = await prisma.orderItem.findMany({
      where: {
        recipientPhone: { in: phones },
        status: { notIn: ['COMPLETED', 'CANCELLED', 'FAILED'] },
        createdAt: { gte: from, lt: to }
      },
      include: {
        bundle: { select: { dataAmount: true } },
        orderGroup: {
          select: {
            id: true, displayId: true, userId: true, totalAmount: true,
            walletDeducted: true, tenantId: true,
            items: { select: { id: true, status: true } }
          }
        }
      }
    });

    // ── DRY RUN: return preview without cancelling ──────────────────────
    if (dryRun) {
      let previewTotal = 0;
      let previewCount = 0;
      const previewRows = [];
      const seen = new Set();

      for (const { phone, dataSize } of pairs) {
        const matches = candidates.filter(item =>
          item.recipientPhone === phone &&
          item.bundle?.dataAmount?.toLowerCase().startsWith(dataSize.toLowerCase())
        );
        if (matches.length === 0) {
          previewRows.push({ phone, dataSize, found: false, orders: [] });
          continue;
        }
        const orders = [];
        for (const item of matches) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          // Estimate refund amount
          let refundAmt = 0;
          if (item.orderGroup.walletDeducted) {
            refundAmt = item.totalPrice || item.unitPrice || 0;
          } else {
            // Look up StorefrontOrder for Paystack amount
            const orderRef = item.reference?.replace(/-\d+$/, '');
            if (orderRef) {
              const linkedOrder = await prisma.order.findFirst({
                where: { reference: orderRef },
                select: { storefrontOrderId: true }
              });
              if (linkedOrder?.storefrontOrderId) {
                const sfOrder = await prisma.storefrontOrder.findUnique({
                  where: { id: linkedOrder.storefrontOrderId },
                  select: { amount: true, paymentMethod: true }
                });
                if (sfOrder?.paymentMethod === 'PAYSTACK') refundAmt = sfOrder.amount || 0;
              }
            }
          }
          previewTotal += refundAmt;
          previewCount++;
          orders.push({ orderId: item.orderGroup.displayId, status: item.status, refundAmt });
        }
        previewRows.push({ phone, dataSize, found: true, orders });
      }

      return res.json({
        success: true,
        dryRun: true,
        matchedOrders: previewCount,
        totalRefund: previewTotal,
        rows: previewRows
      });
    }
    // ────────────────────────────────────────────────────────────────────

    let cancelled = 0;
    let refunded = 0;
    let skipped = 0;
    const details = [];
    const processedItemIds = new Set();

    for (const { phone, dataSize } of pairs) {
      const matches = candidates.filter(item =>
        item.recipientPhone === phone &&
        item.bundle?.dataAmount?.toLowerCase().startsWith(dataSize.toLowerCase())
      );

      if (matches.length === 0) {
        skipped++;
        details.push({ phone, dataSize, result: 'skipped', reason: 'no matching order found' });
        continue;
      }

      for (const item of matches) {
        if (processedItemIds.has(item.id)) continue;
        processedItemIds.add(item.id);
        try {
          await prisma.orderItem.update({
            where: { id: item.id },
            data: { status: 'CANCELLED' }
          });

          const allItems = item.orderGroup.items;
          const updatedStatuses = allItems.map(i => i.id === item.id ? 'CANCELLED' : i.status);
          let newGroupStatus = 'PENDING';
          if (updatedStatuses.every(s => s === 'CANCELLED')) newGroupStatus = 'CANCELLED';
          else if (updatedStatuses.every(s => s === 'COMPLETED')) newGroupStatus = 'COMPLETED';
          else if (updatedStatuses.every(s => s === 'FAILED')) newGroupStatus = 'FAILED';
          else if (updatedStatuses.some(s => s === 'COMPLETED' || s === 'PROCESSING')) newGroupStatus = 'PROCESSING';

          await prisma.orderGroup.update({
            where: { id: item.orderGroup.id },
            data: { summaryStatus: newGroupStatus, status: newGroupStatus }
          });

          // Sync to legacy Order + StorefrontOrder (no profit credited for CANCELLED)
          const orderGroupService = require('../services/order-group.service');
          try {
            await orderGroupService.syncLegacyOrderStatus(item, 'CANCELLED');
          } catch (syncErr) {
            console.error(`[BulkCancelRefund] Sync failed for item ${item.id}:`, syncErr.message);
          }

          // Refund: wallet-paid orders → refund totalAmount to agent wallet
          //         Paystack-paid orders → credit ownerProfit to store owner wallet
          let itemRefunded = false;

          const itemRefundAmount = item.totalPrice || item.unitPrice || 0;
          if (item.orderGroup.walletDeducted && itemRefundAmount > 0) {
            // Wallet-paid order — refund per-item cost back to the agent
            try {
              await walletService.creditWallet(
                item.orderGroup.userId,
                itemRefundAmount,
                `Order cancelled & refunded: ${phone} (${dataSize}GB) - ${item.reference}`,
                `BULK-REFUND-${item.reference}`,
                { entryType: 'REFUND', orderId: item.orderGroup.id }
              );
              itemRefunded = true;
              refunded++;
            } catch (refundErr) {
              if (refundErr.message === 'Duplicate transaction reference') {
                itemRefunded = true;
                refunded++;
              } else {
                console.error(`[BulkCancelRefund] Wallet refund failed for ${item.orderGroup.displayId}:`, refundErr.message);
              }
            }
          } else {
            // Check for Paystack storefront order — credit ownerProfit to store owner
            try {
              const orderRef = item.reference?.replace(/-\d+$/, '');
              if (orderRef) {
                const linkedOrder = await prisma.order.findFirst({
                  where: { reference: orderRef },
                  select: { storefrontOrderId: true }
                });
                if (linkedOrder?.storefrontOrderId) {
                  const sfOrder = await prisma.storefrontOrder.findUnique({
                    where: { id: linkedOrder.storefrontOrderId },
                    include: {
                      storefront: { include: { owner: { select: { id: true } } } }
                    }
                  });
                  if (sfOrder && sfOrder.paymentMethod === 'PAYSTACK' && sfOrder.amount > 0) {
                    const ownerId = sfOrder.storefront.owner.id;
                    await walletService.creditWallet(
                      ownerId,
                      sfOrder.amount,
                      `Order cancelled & refunded: ${phone} (${dataSize}GB) - ${item.reference}`,
                      `BULK-REFUND-PAYSTACK-${item.reference}`,
                      { entryType: 'REFUND', orderId: item.orderGroup.id }
                    );
                    itemRefunded = true;
                    refunded++;
                  }
                }
              }
            } catch (paystackRefundErr) {
              if (paystackRefundErr.message === 'Duplicate transaction reference') {
                itemRefunded = true;
                refunded++;
              } else {
                console.error(`[BulkCancelRefund] Paystack profit refund failed for ${item.orderGroup.displayId}:`, paystackRefundErr.message);
              }
            }
          }

          cancelled++;
          details.push({ phone, dataSize, result: 'cancelled', itemId: item.id, refunded: itemRefunded });
        } catch (itemErr) {
          details.push({ phone, dataSize, result: 'error', reason: itemErr.message, itemId: item.id });
        }
      }
    }

    res.json({
      success: true,
      summary: `${cancelled} order(s) cancelled, ${refunded} refunded, ${skipped} skipped (no match)`,
      cancelled,
      refunded,
      skipped,
      details
    });

  } catch (error) {
    next(error);
  }
});

module.exports = router;
