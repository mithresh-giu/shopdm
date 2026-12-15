const fs = require('fs');
const path = require('path');
const { newDb } = require('pg-mem');

const MIGRATION_SQL = fs.readFileSync(
  path.join(__dirname, '..', '..', 'db', 'migrations', '001_init.sql'),
  'utf8'
);

async function createTestPgDb() {
  const mem = newDb({ autoCreateForeignKeyIndices: true });

  // Clean up any pg-mem DDL edges if needed, keeping real PostgreSQL SQL semantics
  mem.public.none(MIGRATION_SQL);
  mem.public.none(fs.readFileSync(path.resolve(__dirname,'../../db/migrations/002_sessions.sql'),'utf8'));
  mem.public.none(fs.readFileSync(path.resolve(__dirname,'../../db/migrations/003_customer_data.sql'),'utf8'));
  mem.public.none(fs.readFileSync(path.resolve(__dirname,'../../db/migrations/004_session_persistence.sql'),'utf8'));
  mem.public.none(fs.readFileSync(path.resolve(__dirname,'../../db/migrations/005_google_identity.sql'),'utf8'));
  mem.public.none(fs.readFileSync(path.resolve(__dirname,'../../db/migrations/006_apple_identity.sql'),'utf8'));
  mem.public.none(fs.readFileSync(path.resolve(__dirname,'../../db/migrations/007_customers.sql'),'utf8'));
  mem.public.none(fs.readFileSync(path.resolve(__dirname,'../../db/migrations/008_account_phone_and_mfa_method.sql'),'utf8'));

  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();

  return {
    pool,
    query: (text, params = []) => pool.query(text, params),
    withTransaction: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({ query: (text, params = []) => client.query(text, params) });
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }
  };
}

function createTestConfig(overrides = {}) {
  return {
    nodeEnv: 'test',
    encryptionKey: require('node:crypto').randomBytes(32).toString('hex'),
    isProduction: false,
    databaseUrl: 'postgres://pg-mem-test/shopdm',
    jwtSecret: 'test-jwt-secret-key-with-plenty-of-entropy-1234',
    jwtExpiresIn: '7d',
    geminiApiKey: 'test-gemini-key',
    geminiModel: 'gemini-2.5-flash',
    adminEmail: 'owner-admin@example.test',
    adminSetupToken: 'super-secret-setup-token-999',
    emailApiKey: 'test-brevo-key',
    emailFromName: 'ShopDM',
    emailFromAddress: 'noreply@example.test',
    appUrl: 'http://localhost:4000',
    maxUploadMb: 5,
    maxUploadFiles: 5,
    ...overrides
  };
}

function createTestEmailSpy() {
  const sent = [];
  return {
    sent,
    async sendLoginAlert({to}) { sent.push({type:"LOGIN",to}); },
    async sendVerificationEmail({ to, toName, token }) {
      sent.push({ type: 'VERIFY_EMAIL', to, toName, token });
      return { ok: true };
    },
    async sendPasswordResetEmail({ to, toName, code }) {
      sent.push({ type: 'RESET_PASSWORD', to, toName, code });
      return { ok: true };
    },
    async sendAdminTwoFactorCode({ to, toName, code }) {
      sent.push({ type: 'ADMIN_2FA', to, toName, code });
      return { ok: true };
    }
  };
}

function createTestAiSpy() {
  let failNextWith = null;
  const calls = [];
  return {
    calls,
    setFailure(err) {
      failNextWith = err;
    },
    async extractFromText({ text, channel }) {
      calls.push({ kind: 'TEXT', text, channel });
      if (failNextWith) {
        const err = failNextWith;
        failNextWith = null;
        throw err;
      }
      return {
        customer_name: 'Meera Nair',
        phone: '9820112233',
        product: 'Handblock Cotton Kurta Set',
        size: 'M',
        quantity: 2,
        total_price: 1850,
        address: 'B-14 Palm Grove, Bandra West, Mumbai',
        pincode: '400050',
        order_date: null,
        payment_status: 'unknown',
        missing_fields: [],
        ambiguous_fields: [],
        conflicts: [],
        confidence: {
          customer_name: 0.96,
          phone: 0.99,
          product: 0.94,
          total_price: 0.92
        },
        source_text: text
      };
    },
    async extractFromImages({ images, channel }) {
      calls.push({ kind: 'IMAGE', count: images.length, channel });
      if (failNextWith) {
        const err = failNextWith;
        failNextWith = null;
        throw err;
      }
      return {
        customer_name: 'Priya Karthik',
        phone: '9876501234',
        product: 'Silk Mul Kurti',
        size: 'L',
        quantity: 1,
        total_price: 1299,
        address: 'RS Puram, Coimbatore',
        pincode: '641002',
        order_date: null,
        payment_status: 'paid',
        missing_fields: [],
        ambiguous_fields: ['payment_status'],
        conflicts: [],
        confidence: {
          customer_name: 0.93,
          phone: 0.97,
          product: 0.9,
          total_price: 0.88
        },
        source_text: 'Screenshot OCR transcript: Priya Karthik 9876501234 Silk Mul Kurti L 1299'
      };
    }
  };
}

function createTestSmsSpy() {
  const sent = [];
  const verifications = [];
  return {
    sent,
    verifications,
    async sendOtp({ phone }) {
      sent.push({ phone });
      return { accepted: true };
    },
    async verifyOtp({ phone, code }) {
      verifications.push({ phone, code });
      return code === '123456';
    }
  };
}

module.exports = {
  createTestPgDb,
  createTestConfig,
  createTestEmailSpy,
  createTestAiSpy,
  createTestSmsSpy
};
