const express = require('express');
const { z } = require('zod');
const rateLimit = require('express-rate-limit');
const router = express.Router();

const {
  listSellers,
  getSellerDetail,
  updateSellerStatus,
  updateSellerOverrides,
  viewAsSeller,
  getSellerBank,
  verifySellerBank,
  rejectSellerBank,
  TRANSITIONS,
} = require('../controllers/adminSellersController');
const { getOverview } = require('../controllers/overviewController');
const {
  listApplications,
  getApplicationDetail,
  getApplicationDocument,
  updateChecklist,
  addNote,
  requestInfo,
  approveApplication,
  rejectApplication,
} = require('../controllers/applicationsController');
const { listPlatformStaff, inviteStaff, changeRole, removeStaff } = require('../controllers/platformStaffController');
const { listAuditLog, exportAuditLogCsv } = require('../controllers/auditLogController');
const { getSettings, updateSettings } = require('../controllers/settingsController');
const {
  getCategoryTree,
  getCategoryDetail,
  createCategory,
  updateCategory,
  deleteCategory,
  reorderCategories,
} = require('../controllers/adminCategoriesController');
const { listMakes, createMake, updateMake } = require('../controllers/adminVehiclesController');
const {
  listReviewQueue, getReviewDetail, approveListing, rejectListing, suspendListing, reinstateListing,
} = require('../controllers/adminListingsController');
const { getAdminMediaVariant } = require('../controllers/mediaController');
const { getPosStatus, updatePosConnection } = require('../controllers/adminPosController');
const {
  listOrders: listAdminOrders, getOrderDetail: getAdminOrderDetail, getOrdersOverview,
  cancelOrder: cancelAdminOrder, moveOrderOn, addInternalNote, retryPosSend: retryAdminPosSend,
} = require('../controllers/adminOrdersController');
const { stepUpStart: adminStepUpStart, stepUpVerify: adminStepUpVerify } = require('../controllers/adminStepUpController');
const {
  getOverview: getFinanceOverview, listSellerBalances, getCodNotReceived, createAdjustment, updateSettlementMode, getSellerLedger,
} = require('../controllers/adminFinanceController');
const { getMapping, saveMapping, uploadRemittance, listRemittances } = require('../controllers/adminRemittanceController');
const {
  listRuns, createRun, getRun, removeSeller, approve: approvePayoutRun, exportBankCsv, markPaidRoute, markFailedRoute,
} = require('../controllers/adminPayoutController');
const { requireAuth, requirePlatform } = require('../middleware/authMiddleware');
const { validate, requireValidObjectId } = require('../middleware/validate');
const restrictFieldsToOwner = require('../middleware/restrictFieldsToOwner');
const asyncHandler = require('../middleware/asyncHandler');
const { writeLimiter, uploadLimiter } = require('../middleware/rateLimiter');
const requireFreshStepUp = require('../middleware/requireFreshStepUp');
const {
  listReturns: listAdminReturns,
  getReturn: getAdminReturn,
  decide: decideReturn,
  refund: refundReturn,
  getReturnPhoto: getAdminReturnPhoto,
} = require('../controllers/adminReturnsController');
const { withReturnErrors } = require('../controllers/returnsHttp');
const { listMessages, retry: retryMessage } = require('../controllers/messagesController');
const {
  listCustomers, getCustomer, deactivateCustomer, reactivateCustomer, sendCustomerPasswordReset,
} = require('../controllers/adminCustomersController');
const {
  listContent, saveDraft: saveContentDraft, createBanner, uploadBannerImage, publish: publishContent,
  unpublish: unpublishContent, deleteBanner, getAdminImage: getContentImage,
} = require('../controllers/contentController');
const { BANNER_LANGUAGES } = require('../models/ContentBlock');
const { STATUSES: MESSAGE_STATUSES, CHANNELS: MESSAGE_CHANNELS } = require('../models/MessageOutbox');
const {
  STATUSES: RETURN_STATUSES,
  SHIPPING_PAYERS: RETURN_SHIPPING_PAYERS,
  REFUND_METHODS: RETURN_REFUND_METHODS,
} = require('../models/ReturnRequest');
const { upload, handleUploadErrors } = require('../middleware/upload');
const { FIELD_TYPES } = require('../models/Category');
const { VEHICLE_TYPES } = require('../models/VehicleMake');
const { REJECTION_REASONS } = require('../models/Listing');
const { SRI_LANKA_DISTRICTS } = require('../utils/sriLankaDistricts');
const { STATUSES: SELLER_ORDER_STATUSES } = require('../models/SellerOrder');
const { TYPES: LEDGER_TYPES, STATUSES: LEDGER_STATUSES } = require('../models/LedgerEntry');
const { MATCH_STATUSES: REMITTANCE_MATCH_STATUSES } = require('../models/CodRemittanceRow');

const PLATFORM_ROLES = ['platform_owner', 'platform_staff'];
const OWNER_ONLY = ['platform_owner'];

// A broad safety net against hammering any admin write route — keyed by
// user when authenticated, by IP otherwise (middleware/rateLimiter.js).
// Reads are never throttled by this (writeLimiter skips GET/HEAD).
router.use(writeLimiter);

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;

// A malformed id in the URL is handled by requireValidObjectId (404,
// registered per-route below) — none of these body/query schemas
// validate `id` themselves, so there's exactly one place that decides
// what a bad id means.
const DOCUMENT_TYPES = ['br_certificate', 'nic_front', 'nic_back'];

const listSellersQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  status: z.enum(['in_review', 'active', 'suspended', 'closed']).optional(),
  sort: z.string().optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).optional(),
}).strict();

const updateStatusBodySchema = z.object({
  action: z.enum(Object.keys(TRANSITIONS)),
  reason: z.string().trim().min(1, 'Reason is required'),
}).strict();

const updateOverridesBodySchema = z.object({
  commissionOverridePct: z.number().min(0).max(100).nullable().optional(),
  probationUntil: z.string().datetime().nullable().optional(),
  reviewExempt: z.boolean().optional(),
  reason: z.string().trim().min(1, 'Reason is required'),
}).strict();

// --- POS connection (Milestone 4) ---
const updatePosConnectionBodySchema = z.object({
  enabled: z.boolean().optional(),
  baseUrl: z.string().trim().url().optional(),
  integrationKey: z.string().trim().min(8).optional(),
  // Apexora order bridge — the POS's INTEGRATION_ORDERS_KEY, and the switch.
  ordersKey: z.string().trim().min(16).optional(),
  orderBridgeEnabled: z.boolean().optional(),
  reason: z.string().trim().min(1, 'Reason is required'),
}).strict();

const applicationsQuerySchema = z.object({
  status: z.enum(['new', 'info_requested', 'approved', 'rejected']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).optional(),
}).strict();

const checklistBodySchema = z.object({
  brVerified: z.boolean().optional(),
  nicVerified: z.boolean().optional(),
  phoneCalled: z.boolean().optional(),
  addressChecked: z.boolean().optional(),
}).strict();

const noteBodySchema = z.object({
  text: z.string().trim().min(1, 'Note text is required'),
}).strict();

const requestInfoBodySchema = z.object({
  message: z.string().trim().min(1, 'Message is required'),
}).strict();

const rejectBodySchema = z.object({
  reason: z.string().trim().min(1, 'Reason is required'),
}).strict();

const emptyBodySchema = z.object({}).strict();

const inviteStaffBodySchema = z.object({
  email: z.string().trim().toLowerCase().email(),
}).strict();

const changeRoleBodySchema = z.object({
  role: z.enum(['none', 'platform_staff']),
}).strict();

const auditLogQuerySchema = z.object({
  actor: z.string().regex(OBJECT_ID_RE).optional(),
  action: z.string().optional(),
  targetType: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).optional(),
}).strict();

// Milestone 6: one district's delivery rate — updateSettingsBodySchema's
// deliveryRates is a PARTIAL map (only the districts actually being
// changed); settingsController.js merges it key-by-key onto the existing
// map rather than replacing the whole thing.
const deliveryRateZod = z.object({
  firstKgCents: z.number().int().min(0),
  additionalKgCents: z.number().int().min(0),
}).strict();

const updateSettingsBodySchema = z.object({
  defaultReturnWindowDays: z.number().int().min(0).optional(),
  payoutDayOfWeek: z.number().int().min(0).max(6).optional(),
  payoutHoldDays: z.number().int().min(0).optional(),
  reviewRequiredForFirstNListings: z.number().int().min(0).optional(),
  supportPhone: z.string().optional(),
  supportEmail: z.string().optional(),
  supportWhatsapp: z.string().optional(),
  prohibitedKeywords: z.array(z.string().trim().min(1).max(100)).max(200).optional(),
  // --- Milestone 6 ---
  onlineOrderingEnabled: z.boolean().optional(),
  deliveryRates: z.record(z.enum(SRI_LANKA_DISTRICTS), deliveryRateZod).optional(),
  courierName: z.string().trim().min(1).max(80).optional(),
  autoCancelAfterHours: z.number().int().min(1).max(720).optional(),
  // --- Milestone 7 ---
  refusedParcelChargedTo: z.enum(['platform', 'seller']).optional(),
  minimumPayoutCents: z.number().int().min(0).optional(),
  codNotReceivedAfterDays: z.number().int().min(1).max(365).optional(),
  returnResponseDays: z.number().int().min(1).max(30).optional(),
  dispatchWithinHours: z.number().int().min(1).max(336).optional(),
}).strict();

// --- Catalog: categories ---

const localizedZod = (requireEn = false) => z.object({
  en: requireEn ? z.string().trim().min(1) : z.string().trim().optional(),
  si: z.string().trim().optional(),
  ta: z.string().trim().optional(),
}).strict();

const fieldOptionZod = z.object({
  value: z.string().trim().min(1),
  label: localizedZod(true),
}).strict();

// `_id` is how a field update is told apart from a field removal +
// addition (controllers/adminCategoriesController.js's rename guard) —
// optional because a brand-new field the console sends has none yet.
const attributeFieldZod = z.object({
  _id: z.string().regex(OBJECT_ID_RE).optional(),
  key: z.string().trim().min(1).max(60).regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, 'Key must start with a letter and contain only letters, numbers, and underscores'),
  label: localizedZod(true),
  helpText: localizedZod().optional(),
  type: z.enum(FIELD_TYPES),
  required: z.boolean().optional(),
  options: z.array(fieldOptionZod).max(200).optional(),
  unit: z.string().optional(),
  min: z.number().nullable().optional(),
  max: z.number().nullable().optional(),
  maxLength: z.number().int().positive().nullable().optional(),
  showOnProductPage: z.boolean().optional(),
  filterable: z.boolean().optional(),
}).strict();

const returnPolicyZod = z.object({
  returnable: z.boolean().nullable().optional(),
  windowDays: z.number().int().min(0).nullable().optional(),
  note: localizedZod().optional(),
}).strict();

const warrantyRuleZod = z.object({
  minMonths: z.number().int().min(0).nullable().optional(),
}).strict();

const slugZod = z.string().trim().min(1).max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase letters, numbers, and hyphens only');

const createCategoryBodySchema = z.object({
  name: localizedZod(true),
  slug: slugZod,
  parentId: z.string().regex(OBJECT_ID_RE).nullable().optional(),
  icon: z.string().optional(),
  sortOrder: z.number().int().optional(),
  active: z.boolean().optional(),
  commissionRateBps: z.number().int().min(0).max(5000).optional(),
  returnPolicy: returnPolicyZod.optional(),
  warrantyRule: warrantyRuleZod.optional(),
  regulated: z.boolean().nullable().optional(),
  reviewRequired: z.boolean().nullable().optional(),
  prohibitedKeywords: z.array(z.string().trim().min(1).max(100)).max(200).optional(),
  attributeSchema: z.array(attributeFieldZod).max(100).optional(),
}).strict();

const updateCategoryBodySchema = createCategoryBodySchema.partial();

const reorderCategoriesBodySchema = z.object({
  parentId: z.string().regex(OBJECT_ID_RE).nullable(),
  orderedIds: z.array(z.string().regex(OBJECT_ID_RE)).min(1).max(500),
}).strict();

// --- Listings (Milestone 3) ---

const listingQueueQuerySchema = z.object({
  seller: z.string().regex(OBJECT_ID_RE).optional(),
  category: z.string().regex(OBJECT_ID_RE).optional(),
  type: z.enum(['new', 'revision']).optional(),
  regulated: z.enum(['true', 'false']).optional(),
  status: z.enum(['all', 'draft', 'in_review', 'published', 'rejected', 'hidden', 'suspended']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).optional(),
}).strict();

const rejectListingBodySchema = z.object({
  reasons: z.array(z.enum(REJECTION_REASONS)).min(1, 'At least one reason is required').max(20),
  note: z.string().trim().max(2000).optional(),
}).strict();

const suspendListingBodySchema = z.object({
  reason: z.string().trim().min(1, 'Reason is required'),
}).strict();

const reinstateListingBodySchema = z.object({
  to: z.enum(['published', 'hidden']),
}).strict();

const adminMediaParamsSchema = z.object({
  id: z.string(),
  size: z.enum(['thumb', 'medium', 'large']),
  format: z.enum(['webp', 'jpg']),
}).strict();

// --- Catalog: vehicles ---

const vehicleModelZod = z.object({
  _id: z.string().regex(OBJECT_ID_RE).optional(),
  name: z.string().trim().min(1),
  yearFrom: z.number().int().nullable().optional(),
  yearTo: z.number().int().nullable().optional(),
  active: z.boolean().optional(),
}).strict();

const createMakeBodySchema = z.object({
  name: z.string().trim().min(1),
  type: z.enum(VEHICLE_TYPES),
  active: z.boolean().optional(),
  models: z.array(vehicleModelZod).max(500).optional(),
}).strict();

const updateMakeBodySchema = createMakeBodySchema.partial();

const listMakesQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).optional(),
}).strict();

// Not a malformed-id case (requireValidObjectId handles that) — just an
// unrecognized document type, a plain 400.
function requireValidDocumentType(req, res, next) {
  if (!DOCUMENT_TYPES.includes(req.params.type)) {
    return res.status(400).json({ message: 'Invalid document type' });
  }
  return next();
}

router.get('/overview', requireAuth, requirePlatform(PLATFORM_ROLES), asyncHandler(getOverview));

router.get(
  '/sellers',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  validate({ query: listSellersQuerySchema }),
  asyncHandler(listSellers)
);
router.get(
  '/sellers/:id',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  asyncHandler(getSellerDetail)
);
router.patch(
  '/sellers/:id/status',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: updateStatusBodySchema }),
  asyncHandler(updateSellerStatus)
);
router.patch(
  '/sellers/:id/overrides',
  requireAuth,
  requirePlatform(OWNER_ONLY),
  requireValidObjectId('id'),
  validate({ body: updateOverridesBodySchema }),
  asyncHandler(updateSellerOverrides)
);
router.post(
  '/sellers/:id/view-as',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  asyncHandler(viewAsSeller)
);

// --- POS connection (Milestone 4) ---
router.get(
  '/sellers/:id/pos',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  asyncHandler(getPosStatus)
);
router.patch(
  '/sellers/:id/pos',
  requireAuth,
  requirePlatform(OWNER_ONLY),
  requireValidObjectId('id'),
  validate({ body: updatePosConnectionBodySchema }),
  asyncHandler(updatePosConnection)
);

// --- Bank verification (Milestone 1B) ---
router.get(
  '/sellers/:id/bank',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  asyncHandler(getSellerBank)
);
router.patch(
  '/sellers/:id/bank/verify',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: emptyBodySchema }),
  asyncHandler(verifySellerBank)
);
router.patch(
  '/sellers/:id/bank/reject',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: rejectBodySchema }),
  asyncHandler(rejectSellerBank)
);

// --- Applications ---
router.get(
  '/applications',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  validate({ query: applicationsQuerySchema }),
  asyncHandler(listApplications)
);
router.get(
  '/applications/:id',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  asyncHandler(getApplicationDetail)
);
router.get(
  '/applications/:id/documents/:type',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  requireValidDocumentType,
  asyncHandler(getApplicationDocument)
);
router.patch(
  '/applications/:id/checklist',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: checklistBodySchema }),
  asyncHandler(updateChecklist)
);
router.post(
  '/applications/:id/notes',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: noteBodySchema }),
  asyncHandler(addNote)
);
router.post(
  '/applications/:id/request-info',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: requestInfoBodySchema }),
  asyncHandler(requestInfo)
);
router.post(
  '/applications/:id/approve',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: emptyBodySchema }),
  asyncHandler(approveApplication)
);
router.post(
  '/applications/:id/reject',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: rejectBodySchema }),
  asyncHandler(rejectApplication)
);

// --- Platform staff (owner only) ---
router.get('/platform-staff', requireAuth, requirePlatform(OWNER_ONLY), asyncHandler(listPlatformStaff));
router.post(
  '/platform-staff/invite',
  requireAuth,
  requirePlatform(OWNER_ONLY),
  validate({ body: inviteStaffBodySchema }),
  asyncHandler(inviteStaff)
);
router.patch(
  '/platform-staff/:id/role',
  requireAuth,
  requirePlatform(OWNER_ONLY),
  requireValidObjectId('id'),
  validate({ body: changeRoleBodySchema }),
  asyncHandler(changeRole)
);
router.delete(
  '/platform-staff/:id',
  requireAuth,
  requirePlatform(OWNER_ONLY),
  requireValidObjectId('id'),
  asyncHandler(removeStaff)
);

// --- Audit log (read-only — no edit/delete route exists) ---
router.get(
  '/audit-log',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  validate({ query: auditLogQuerySchema }),
  asyncHandler(listAuditLog)
);
router.get(
  '/audit-log/export.csv',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  validate({ query: auditLogQuerySchema }),
  asyncHandler(exportAuditLogCsv)
);

// --- Returns (Milestone 8) ---
const adminReturnsQuerySchema = z.object({
  status: z.enum(RETURN_STATUSES).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();
const decideReturnBodySchema = z.object({
  decision: z.enum(['uphold', 'dismiss']),
  note: z.string().trim().min(1, 'A note is required').max(1000),
}).strict();
const refundReturnBodySchema = z.object({
  payer: z.enum(RETURN_SHIPPING_PAYERS),
  shippingCents: z.number().int().min(0).max(100000000),
  method: z.enum(RETURN_REFUND_METHODS),
  reference: z.string().trim().min(1, 'Enter the transfer reference or receipt number').max(100),
}).strict();

router.get('/returns', requireAuth, requirePlatform(PLATFORM_ROLES), validate({ query: adminReturnsQuerySchema }), asyncHandler(listAdminReturns));
router.get('/returns/:id', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), asyncHandler(getAdminReturn));
router.get('/returns/:id/photos/:index', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), asyncHandler(getAdminReturnPhoto));
router.post(
  '/returns/:id/decide',
  requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'),
  validate({ body: decideReturnBodySchema }),
  asyncHandler(withReturnErrors(decideReturn))
);
router.post(
  '/returns/:id/refund',
  requireAuth, requirePlatform(OWNER_ONLY), requireValidObjectId('id'), requireFreshStepUp,
  validate({ body: refundReturnBodySchema }),
  asyncHandler(withReturnErrors(refundReturn))
);

// --- Settings ---
router.get('/settings', requireAuth, requirePlatform(PLATFORM_ROLES), asyncHandler(getSettings));
router.patch(
  '/settings',
  requireAuth,
  requirePlatform(OWNER_ONLY),
  // Ordering on/off, delivery rates and payout rules move money — same
  // fresh password + OTP step-up as adjustments and payout approval.
  requireFreshStepUp,
  validate({ body: updateSettingsBodySchema }),
  asyncHandler(updateSettings)
);

// --- Catalog: categories (Milestone 2) ---
// commissionRateBps/regulated/reviewRequired are owner-only on both
// create and update — restrictFieldsToOwner runs after validate() so it
// only ever inspects a body that's already known to be well-formed.
const OWNER_ONLY_CATEGORY_FIELDS = ['commissionRateBps', 'regulated', 'reviewRequired'];

router.get('/catalog/categories', requireAuth, requirePlatform(PLATFORM_ROLES), asyncHandler(getCategoryTree));
router.get(
  '/catalog/categories/:id',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  asyncHandler(getCategoryDetail)
);
router.post(
  '/catalog/categories',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  validate({ body: createCategoryBodySchema }),
  restrictFieldsToOwner(OWNER_ONLY_CATEGORY_FIELDS),
  asyncHandler(createCategory)
);
router.patch(
  '/catalog/categories/reorder',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  validate({ body: reorderCategoriesBodySchema }),
  asyncHandler(reorderCategories)
);
router.patch(
  '/catalog/categories/:id',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: updateCategoryBodySchema }),
  restrictFieldsToOwner(OWNER_ONLY_CATEGORY_FIELDS),
  asyncHandler(updateCategory)
);
router.delete(
  '/catalog/categories/:id',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  asyncHandler(deleteCategory)
);

// --- Listings (Milestone 3) ---
router.get(
  '/listings',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  validate({ query: listingQueueQuerySchema }),
  asyncHandler(listReviewQueue)
);
router.get(
  '/listings/:id',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  asyncHandler(getReviewDetail)
);
router.post(
  '/listings/:id/approve',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: emptyBodySchema }),
  asyncHandler(approveListing)
);
router.post(
  '/listings/:id/reject',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: rejectListingBodySchema }),
  asyncHandler(rejectListing)
);
router.post(
  '/listings/:id/suspend',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: suspendListingBodySchema }),
  asyncHandler(suspendListing)
);
router.post(
  '/listings/:id/reinstate',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: reinstateListingBodySchema }),
  asyncHandler(reinstateListing)
);
router.get(
  '/listings/media/:id/:size/:format',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ params: adminMediaParamsSchema }),
  asyncHandler(getAdminMediaVariant)
);

// --- Catalog: vehicles (Milestone 2) ---
router.get(
  '/vehicles',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  validate({ query: listMakesQuerySchema }),
  asyncHandler(listMakes)
);
router.post(
  '/vehicles',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  validate({ body: createMakeBodySchema }),
  asyncHandler(createMake)
);
router.patch(
  '/vehicles/:id',
  requireAuth,
  requirePlatform(PLATFORM_ROLES),
  requireValidObjectId('id'),
  validate({ body: updateMakeBodySchema }),
  asyncHandler(updateMake)
);

// --- Orders (Milestone 6 Part F) ---
const OBJECT_ID_RE_ORDERS = /^[0-9a-fA-F]{24}$/;

const adminOrdersQuerySchema = z.object({
  seller: z.string().regex(OBJECT_ID_RE_ORDERS).optional(),
  status: z.enum(SELLER_ORDER_STATUSES).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  district: z.enum(SRI_LANKA_DISTRICTS).optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).optional(),
  // Follow-up #2 — "Refund needed" (always empty today, every order is
  // COD; the guard for Milestone 7's prepaid orders).
  refundNeeded: z.enum(['true', 'false']).optional(),
  // Apexora order bridge — "POS send failed" / "Waiting to reach the POS".
  posBridge: z.enum(['failed', 'waiting']).optional(),
}).strict();

const adminCancelOrderBodySchema = z.object({ reason: z.string().trim().min(1).max(300) }).strict();
const moveOrderOnBodySchema = z.object({
  toStatus: z.enum(['confirmed', 'packed', 'shipped', 'delivered']),
  reason: z.string().trim().min(1).max(300),
}).strict();
const addNoteBodySchema = z.object({ text: z.string().trim().min(1).max(1000) }).strict();

router.get('/orders-overview', requireAuth, requirePlatform(PLATFORM_ROLES), asyncHandler(getOrdersOverview));
router.get('/orders', requireAuth, requirePlatform(PLATFORM_ROLES), validate({ query: adminOrdersQuerySchema }), asyncHandler(listAdminOrders));
router.get('/orders/:id', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), asyncHandler(getAdminOrderDetail));
router.post(
  '/orders/:id/cancel',
  requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'),
  validate({ body: adminCancelOrderBodySchema }),
  asyncHandler(cancelAdminOrder)
);
router.post(
  '/orders/:id/move-on',
  requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'),
  validate({ body: moveOrderOnBodySchema }),
  asyncHandler(moveOrderOn)
);
router.post(
  '/orders/:id/pos-retry',
  requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'),
  validate({ body: z.object({}).strict() }),
  asyncHandler(retryAdminPosSend)
);
router.post(
  '/orders/:id/notes',
  requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'),
  validate({ body: addNoteBodySchema }),
  asyncHandler(addInternalNote)
);

// --- Finance (Milestone 7) ---

// Step-up shares the seller side's brute-force concerns — same limiter
// shape as sellerRoutes.js's stepUpLimiter.
const stepUpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 1000 : 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many attempts. Please wait a few minutes and try again.' },
});
const stepUpStartSchema = z.object({ password: z.string().min(1) }).strict();
const stepUpVerifySchema = z.object({ code: z.string().regex(/^\d{6}$/, 'Code must be 6 digits') }).strict();
router.post('/step-up', requireAuth, requirePlatform(OWNER_ONLY), stepUpLimiter, validate({ body: stepUpStartSchema }), asyncHandler(adminStepUpStart));
router.post('/step-up/verify', requireAuth, requirePlatform(OWNER_ONLY), stepUpLimiter, validate({ body: stepUpVerifySchema }), asyncHandler(adminStepUpVerify));

router.get('/finance/overview', requireAuth, requirePlatform(PLATFORM_ROLES), asyncHandler(getFinanceOverview));
router.get('/finance/sellers', requireAuth, requirePlatform(PLATFORM_ROLES), asyncHandler(listSellerBalances));
router.get('/finance/cod-not-received', requireAuth, requirePlatform(PLATFORM_ROLES), asyncHandler(getCodNotReceived));

const sellerLedgerQuerySchema = z.object({
  type: z.enum(LEDGER_TYPES).optional(),
  status: z.enum(LEDGER_STATUSES).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).optional(),
}).strict();
router.get(
  '/finance/sellers/:id/ledger',
  requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'),
  validate({ query: sellerLedgerQuerySchema }),
  asyncHandler(getSellerLedger)
);

const adjustmentBodySchema = z.object({
  amountCents: z.number().int().refine((n) => n !== 0, 'Amount cannot be zero'),
  reason: z.string().trim().min(1, 'Reason is required').max(500),
}).strict();
router.post(
  '/finance/sellers/:id/adjustments',
  requireAuth, requirePlatform(OWNER_ONLY), requireValidObjectId('id'), requireFreshStepUp,
  validate({ body: adjustmentBodySchema }),
  asyncHandler(createAdjustment)
);

const settlementModeBodySchema = z.object({ settlementMode: z.enum(['payout', 'internal']) }).strict();
router.patch(
  '/finance/sellers/:id/settlement-mode',
  requireAuth, requirePlatform(OWNER_ONLY), requireValidObjectId('id'),
  validate({ body: settlementModeBodySchema }),
  asyncHandler(updateSettlementMode)
);

// --- COD remittances (Part B) ---
const mappingBodySchema = z.object({
  trackingNumberColumn: z.string().trim().min(1),
  codAmountColumn: z.string().trim().min(1),
  remittanceDateColumn: z.string().trim().min(1),
  referenceColumn: z.string().trim().min(1),
}).strict();
router.get('/finance/remittances/mapping/:courier', requireAuth, requirePlatform(PLATFORM_ROLES), asyncHandler(getMapping));
router.put(
  '/finance/remittances/mapping/:courier',
  requireAuth, requirePlatform(OWNER_ONLY),
  validate({ body: mappingBodySchema }),
  asyncHandler(saveMapping)
);

const remittancesQuerySchema = z.object({
  courierName: z.string().trim().optional(),
  matchStatus: z.enum(REMITTANCE_MATCH_STATUSES).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).optional(),
}).strict();
router.get('/finance/remittances', requireAuth, requirePlatform(PLATFORM_ROLES), validate({ query: remittancesQuerySchema }), asyncHandler(listRemittances));

const uploadRemittanceBodySchema = z.object({ courierName: z.string().trim().min(1) }).strict();
router.post(
  '/finance/remittances/upload',
  requireAuth, requirePlatform(PLATFORM_ROLES),
  uploadLimiter,
  handleUploadErrors(upload.single('file')),
  validate({ body: uploadRemittanceBodySchema }),
  asyncHandler(uploadRemittance)
);

// --- Payout runs (Part C) ---
router.get('/finance/payout-runs', requireAuth, requirePlatform(PLATFORM_ROLES), asyncHandler(listRuns));
router.post('/finance/payout-runs', requireAuth, requirePlatform(PLATFORM_ROLES), asyncHandler(createRun));
router.get('/finance/payout-runs/:id', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), asyncHandler(getRun));
router.delete(
  '/finance/payout-runs/:id/sellers/:sellerId',
  requireAuth, requirePlatform(OWNER_ONLY), requireValidObjectId('id'), requireValidObjectId('sellerId'),
  asyncHandler(removeSeller)
);
router.post(
  '/finance/payout-runs/:id/approve',
  requireAuth, requirePlatform(OWNER_ONLY), requireValidObjectId('id'), requireFreshStepUp,
  asyncHandler(approvePayoutRun)
);
router.get(
  '/finance/payout-runs/:id/export.csv',
  requireAuth, requirePlatform(OWNER_ONLY), requireValidObjectId('id'), requireFreshStepUp,
  asyncHandler(exportBankCsv)
);

const markPaidBodySchema = z.object({
  bankReference: z.string().trim().min(1, 'Bank reference is required'),
  paidDate: z.string().datetime().optional(),
}).strict();
router.post(
  '/finance/payouts/:id/mark-paid',
  requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'),
  validate({ body: markPaidBodySchema }),
  asyncHandler(markPaidRoute)
);
const markFailedBodySchema = z.object({ reason: z.string().trim().min(1, 'Reason is required').max(500) }).strict();
router.post(
  '/finance/payouts/:id/mark-failed',
  requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'),
  validate({ body: markFailedBodySchema }),
  asyncHandler(markFailedRoute)
);

// --- Messages (Milestone 9) — outgoing email/SMS log and retry.
const messagesQuerySchema = z.object({
  status: z.enum(MESSAGE_STATUSES).optional(),
  channel: z.enum(MESSAGE_CHANNELS).optional(),
  template: z.string().trim().max(60).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();
router.get('/messages', requireAuth, requirePlatform(PLATFORM_ROLES), validate({ query: messagesQuerySchema }), asyncHandler(listMessages));
router.post('/messages/:id/retry', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), validate({ body: z.object({}).strict() }), asyncHandler(retryMessage));

// --- Customers (Milestone 10)
const customersQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(['active', 'deactivated']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();
const customerReasonSchema = z.object({ reason: z.string().trim().min(3, 'Give a reason').max(500) }).strict();
router.get('/customers', requireAuth, requirePlatform(PLATFORM_ROLES), validate({ query: customersQuerySchema }), asyncHandler(listCustomers));
router.get('/customers/:id', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), asyncHandler(getCustomer));
router.post('/customers/:id/deactivate', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), validate({ body: customerReasonSchema }), asyncHandler(deactivateCustomer));
router.post('/customers/:id/reactivate', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), validate({ body: customerReasonSchema }), asyncHandler(reactivateCustomer));
router.post('/customers/:id/send-password-reset', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), validate({ body: z.object({}).strict() }), asyncHandler(sendCustomerPasswordReset));

// --- Content (Milestone 10) — drafts never reach the storefront; publish
// and unpublish are audited.
const localizedText = (max) => z.object({ en: z.string().max(max).optional(), si: z.string().max(max).optional(), ta: z.string().max(max).optional() }).strict();
const contentLink = z.string().trim().max(500).refine((v) => v === '' || /^\/(?!\/)/.test(v) || /^https?:\/\//.test(v), 'Link must start with / or http(s)://');
const contentDraftSchema = z.object({
  title: localizedText(200).optional(),
  body: localizedText(20000).optional(),
  text: localizedText(200).optional(),
  link: contentLink.optional(),
  language: z.enum(BANNER_LANGUAGES).optional(),
  startsAt: z.coerce.date().nullable().optional(),
  endsAt: z.coerce.date().nullable().optional(),
  sortOrder: z.number().int().min(0).max(1000).optional(),
}).strict();
router.get('/content', requireAuth, requirePlatform(PLATFORM_ROLES), asyncHandler(listContent));
router.post('/content/banners', requireAuth, requirePlatform(PLATFORM_ROLES), validate({ body: contentDraftSchema }), asyncHandler(createBanner));
router.put('/content/:id', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), validate({ body: contentDraftSchema }), asyncHandler(saveContentDraft));
router.post('/content/:id/image', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), uploadLimiter, handleUploadErrors(upload.single('file')), asyncHandler(uploadBannerImage));
router.get('/content/:id/image', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), validate({ query: z.object({ version: z.enum(['draft', 'published']).optional() }).strict() }), asyncHandler(getContentImage));
router.post('/content/:id/publish', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), validate({ body: z.object({}).strict() }), asyncHandler(publishContent));
router.post('/content/:id/unpublish', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), validate({ body: z.object({}).strict() }), asyncHandler(unpublishContent));
router.delete('/content/:id', requireAuth, requirePlatform(PLATFORM_ROLES), requireValidObjectId('id'), asyncHandler(deleteBanner));

module.exports = router;
