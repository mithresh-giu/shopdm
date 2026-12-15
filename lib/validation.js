const { z } = require('zod');

const UI_STATUSES = ['Unpaid', 'Paid', 'Packed', 'Delivered'];
const PAYMENT_TYPES = ['Online/UPI', 'Cash on delivery'];

function normalizeIndianPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  return digits;
}

function extractPincode(text) {
  if (!text) return null;
  const m = String(text).match(/\b([1-9]\d{5})\b/);
  return m ? m[1] : null;
}

function toDbPaymentMethod(uiPaymentType) {
  return uiPaymentType === 'Cash on delivery' ? 'COD' : 'ONLINE_UPI';
}

function toUiPaymentType(dbPaymentMethod) {
  return dbPaymentMethod === 'COD' ? 'Cash on delivery' : 'Online/UPI';
}

function toDbStatuses(uiStatus, paymentMethod = 'ONLINE_UPI', currentPaymentStatus = 'UNPAID') {
  switch (uiStatus) {
    case 'Paid':
      return { paymentStatus: 'PAID', deliveryStatus: 'PENDING' };
    case 'Packed':
      return {
        paymentStatus: paymentMethod === 'COD' ? currentPaymentStatus : 'PAID',
        deliveryStatus: 'PACKED'
      };
    case 'Delivered':
      return {
        paymentStatus: paymentMethod === 'COD' ? currentPaymentStatus : 'PAID',
        deliveryStatus: 'DELIVERED'
      };
    case 'Unpaid':
    default:
      return { paymentStatus: 'UNPAID', deliveryStatus: 'PENDING' };
  }
}

function toUiStatus(paymentStatus, deliveryStatus) {
  if (deliveryStatus === 'DELIVERED') return 'Delivered';
  if (deliveryStatus === 'PACKED') return 'Packed';
  if (paymentStatus === 'PAID') return 'Paid';
  return 'Unpaid';
}

function formatOrderRow(row) {
  const created = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
  const ist = new Date(created.getTime() + 5.5 * 60 * 60 * 1000);
  const yyyy = ist.getUTCFullYear();
  const mm = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(ist.getUTCDate()).padStart(2, '0');
  const paymentMethod = row.payment_method || 'ONLINE_UPI';
  const paymentStatus = row.payment_status || 'UNPAID';
  const deliveryStatus = row.delivery_status || 'PENDING';

  return {
    id: row.id,
    orderCode: row.order_code,
    clientOrderId: row.client_order_id || null,
    name: row.customer_name,
    phone: row.phone,
    item: row.product_name,
    size: row.size || '',
    quantity: Number(row.quantity),
    price: Number(row.total_price),
    address: row.address || '',
    pincode: row.pincode || '',
    paymentMethod,
    paymentType: toUiPaymentType(paymentMethod),
    paymentStatus,
    deliveryStatus,
    codPending: paymentMethod === 'COD' && paymentStatus === 'UNPAID',
    status: toUiStatus(paymentStatus, deliveryStatus),
    sourceJobId: row.source_job_id || null,
    createdDate: `${yyyy}-${mm}-${dd}`,
    createdAt: created.getTime(),
    updatedAt: row.updated_at ? new Date(row.updated_at).getTime() : created.getTime()
  };
}

function escapeCsvCell(value) {
  let str = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const phoneSchema = z
  .string()
  .trim()
  .regex(/^[+0-9 ()-]+$/, 'Enter the complete mobile number.').transform((v) => normalizeIndianPhone(v))
  .refine((digits) => /^[6-9]\d{9}$/.test(digits), 'Enter a valid 10-digit Indian mobile number.');

const upiOptionalSchema = z
  .string()
  .trim()
  .max(100)
  .optional()
  .default('')
  .refine((v) => !v || /^[a-zA-Z0-9.\-_]{2,}@[a-zA-Z]{2,}$/.test(v), 'Enter a valid UPI ID (e.g. shop@okicici) or leave blank.');

const registerSchema = z.object({
  setupToken: z.string().max(256).optional(),
  terms: z.boolean().refine((v) => v === true, 'Agree to the Terms and Privacy Policy before signing up.'),
  name: z.string().trim().min(2, 'Name must be at least 2 characters.').max(80),
  email: z.string().trim().email('Valid email is required.').max(120).transform((s) => s.toLowerCase()),
  phone: phoneSchema.optional(),
  phoneConsent: z.boolean().default(false),
  password: z.string().min(8, 'Password must be at least 8 characters.').refine(value => Buffer.byteLength(value) <= 72, 'Password must be at most 72 UTF-8 bytes.'),
  shopName: z.string().trim().min(2, 'Shop name must be at least 2 characters.').max(100),
  upiId: upiOptionalSchema
}).refine(value => !value.phone || value.phoneConsent, {
  message: 'Consent is required to receive account SMS codes at this number.',
  path: ['phoneConsent']
});

const loginSchema = z.object({
  email: z.string().trim().email('Valid email is required.').max(120).transform((s) => s.toLowerCase()),
  password: z.string().min(1, 'Password is required.'),
  rememberMe: z.boolean().default(true)
});

const verifyEmailSchema = z.object({
  token: z.string().trim().min(16, 'Valid verification token is required.').max(256)
});

const emailOnlySchema = z.object({
  email: z.string().trim().email('Valid email is required.').max(120).transform((s) => s.toLowerCase())
});

const forgotPasswordSchema = emailOnlySchema.extend({
  channel: z.enum(['EMAIL', 'SMS']).default('EMAIL')
});

const phoneVerifySchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit SMS code.')
});

const phoneSignupVerifySchema = phoneVerifySchema.extend({ email: emailOnlySchema.shape.email });

const phoneSetupSchema = z.object({ phone: phoneSchema });

const resetPasswordSchema = z.object({
  email: emailOnlySchema.shape.email.optional(),
  channel: z.enum(['EMAIL', 'SMS']).optional(),
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit reset code.').optional(),
  token: z.string().trim().min(16, 'Valid reset token is required.').max(256).optional(),
  newPassword: z.string().min(8, 'Password must be at least 8 characters.').refine(value => Buffer.byteLength(value) <= 72, 'Password must be at most 72 UTF-8 bytes.')
}).refine(value =>
  (Boolean(value.email) && Boolean(value.code) && !value.token) ||
  (Boolean(value.token) && !value.code && !value.email && value.channel !== 'SMS'),
{ message: 'Enter the email address and 6-digit reset code, or a valid reset token.', path: ['code'] });

const twoFactorVerifySchema = z.object({
  challengeToken: z.string().trim().min(16),
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit verification code.'),
  rememberMe: z.boolean().default(true)
});

const twoFactorToggleSchema = z.object({
  enabled: z.boolean(),
  method: z.enum(['EMAIL', 'SMS']).default('EMAIL')
});

const deleteAccountSchema = z.object({
  password: z.string().min(1, 'Enter your password to confirm account deletion.')
});

const shopUpdateSchema = z.object({
  shopName: z.string().trim().min(2, 'Shop name is required.').max(100),
  upiId: upiOptionalSchema
});

const customerProfileSchema = z.object({
  name: z.string().trim().min(1, 'Customer name is required.').max(120),
  phone: phoneSchema,
  address: z.string().trim().max(500).optional().default(''),
  pincode: z.string().trim().optional().default('').refine(v => !v || /^[1-9]\d{5}$/.test(v), 'Enter a valid 6-digit PIN code.')
});

const uiStatusEnum = z.enum(['Unpaid', 'Paid', 'Packed', 'Delivered']);
const paymentTypeEnum = z.enum(['Online/UPI', 'Cash on delivery']);

const orderCreateSchema = z.object({
  name: z.string().trim().min(1, 'Customer name is required.').max(120),
  phone: phoneSchema,
  item: z.string().trim().min(1, 'Product name is required.').max(200),
  size: z.string().trim().max(40).optional().default(''),
  quantity: z.coerce.number().int().min(1, 'Quantity must be at least 1.').max(9999),
  price: z.coerce.number().int().min(1, 'Price must be greater than ₹0.').max(10000000),
  address: z.string().trim().max(500).optional().default(''),
  pincode: z
    .string()
    .trim()
    .optional()
    .default('')
    .refine((v) => !v || /^[1-9]\d{5}$/.test(v), 'Enter a valid 6-digit PIN code.'),
  paymentType: paymentTypeEnum.optional().default('Online/UPI'),
  status: uiStatusEnum.optional().default('Unpaid'),
  paymentConfirmed: z.boolean().optional().default(false),
  sourceJobId: z.string().uuid().optional().nullable(),
  clientOrderId: z.string().uuid('An order request ID is required.')
});

const orderUpdateSchema = z.object({
  name: z.string().trim().min(1, 'Customer name is required.').max(120),
  phone: phoneSchema,
  item: z.string().trim().min(1, 'Product name is required.').max(200),
  size: z.string().trim().max(40).optional().default(''),
  quantity: z.coerce.number().int().min(1).max(9999),
  price: z.coerce.number().int().min(1).max(10000000),
  address: z.string().trim().max(500).optional().default(''),
  pincode: z
    .string()
    .trim()
    .optional()
    .default('')
    .refine((v) => !v || /^[1-9]\d{5}$/.test(v), 'Enter a valid 6-digit PIN code.'),
  paymentType: paymentTypeEnum.optional().default('Online/UPI'),
  status: uiStatusEnum,
  paymentConfirmed: z.boolean().optional().default(false),
  expectedUpdatedAt: z.number().int().positive().optional()
});

const orderStatusSchema = z.object({
  status: uiStatusEnum,
  paymentConfirmed: z.boolean().optional().default(false),
  expectedUpdatedAt: z.number().int().positive().optional()
});

const importOrdersSchema = z.object({
  paymentConfirmed: z.boolean().default(false),
  orders: z.array(
    z.object({
      clientOrderId: z.string().trim().min(1).max(80),
      name: z.string().trim().min(1).max(120),
      phone: phoneSchema,
      item: z.string().trim().min(1).max(200),
      size: z.string().trim().max(40).optional().default(''),
      quantity: z.coerce.number().int().min(1).max(9999).default(1),
      price: z.coerce.number().int().min(1).max(10000000),
      address: z.string().trim().max(500).optional().default(''),
      pincode: z.string().trim().regex(/^(?:[1-9]\d{5})?$/).optional().default(''),
      paymentType: paymentTypeEnum.optional().default('Online/UPI'),
      status: uiStatusEnum.optional().default('Unpaid'),
      paymentStatus: z.enum(['PAID','UNPAID']).optional(),
      createdAt: z.number().int().min(0).max(8640000000000000).optional()
    })
  ).max(200)
});

const extractTextSchema = z.object({
  text: z.string().trim().min(3, 'Paste a customer message (at least 3 characters).').max(8000),
  channel: z.enum(['whatsapp', 'instagram', 'auto']).optional().default('auto')
});

const adminClaimSchema = z.object({
  setupToken: z.string().trim().min(8, 'Admin setup token is required.')
});

const adminUserActionSchema = z.object({
  action: z.enum(['suspend', 'restore', 'set_plan', 'reset_plan', 'delete']),
  planCode: z.enum(['FREE_LAUNCH', 'FREE', 'PRO']).optional()
});

const adminSettingsSchema = z.object({
  freeLaunchMode: z.boolean().optional(),
  aiEnabled: z.boolean().optional(),
  announcementText: z.string().trim().max(280).optional(),
  plans: z.array(
    z.object({
      code: z.enum(['FREE_LAUNCH', 'FREE', 'PRO']),
      monthlyOrderLimit: z.number().int().min(1).max(100000).nullable(),
      dailyAiLimit: z.number().int().min(0).max(10000)
    })
  ).optional()
});

module.exports = {
  UI_STATUSES,
  PAYMENT_TYPES,
  normalizeIndianPhone,
  extractPincode,
  toDbPaymentMethod,
  toUiPaymentType,
  toDbStatuses,
  toUiStatus,
  formatOrderRow,
  escapeCsvCell,
  registerSchema,
  loginSchema,
  verifyEmailSchema,
  emailOnlySchema,
  forgotPasswordSchema,
  phoneVerifySchema,
  phoneSignupVerifySchema,
  phoneSetupSchema,
  resetPasswordSchema,
  twoFactorVerifySchema,
  twoFactorToggleSchema,
  deleteAccountSchema,
  shopUpdateSchema,
  customerProfileSchema,
  orderCreateSchema,
  orderUpdateSchema,
  orderStatusSchema,
  importOrdersSchema,
  extractTextSchema,
  adminClaimSchema,
  adminUserActionSchema,
  adminSettingsSchema
};
