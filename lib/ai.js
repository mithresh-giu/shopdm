const { AppError } = require('./errors');
const { normalizeIndianPhone, extractPincode } = require('./validation');

const EXTRACTION_SYSTEM_PROMPT = `You are an order-extraction AI for ShopDM, serving small Instagram and WhatsApp sellers in India.
Extract structured customer order details from WhatsApp or Instagram DM conversations (text or chat screenshots, including multiple sequential screenshots).

Rules:
1. Support English, Tamil (தமிழ்), and Tanglish/informal Indian chat spelling mistakes (e.g. "pls", "qty", "rs", "size m", "pin", "gpay done", "cod"), across light-mode and dark-mode WhatsApp/Instagram screenshots, compressed images, and long threads.
2. In long conversations, extract the final confirmed order, revised price, and latest confirmed delivery address rather than abandoned drafts.
3. NEVER invent, guess, or hallucinate missing customer names, masked phones (e.g. "98xxxxxx12"), prices, or addresses. Return null when unavailable.
4. Payment status must be "paid", "unpaid", or "unknown". Only set "paid" or "unpaid" when explicitly supported by the chat.
5. Payment type must be "Cash on delivery" when COD/cash on delivery is stated, "Online/UPI" when UPI/GPay/PhonePe/Paytm/online is stated, or null if unknown.
6. If multiple products appear in the conversation, include each in "items", summarize the combined product name in "product", sum quantity/price if clear, and add "multiple_products" to "ambiguous_fields".
7. If prices or quantities conflict across messages, list a clear note in "conflicts" and add the field to "ambiguous_fields".
8. Provide per-field confidence scores from 0.0 to 1.0 in "confidence" for any non-null extracted field.
9. Include "source_text" containing the original text or faithful OCR transcript of the screenshot(s).

Respond ONLY with valid JSON matching this schema:
{
  "customer_name": string | null,
  "phone": string | null,
  "product": string | null,
  "size": string | null,
  "quantity": number | null,
  "total_price": number | null,
  "address": string | null,
  "pincode": string | null,
  "delivery_instructions": string | null,
  "order_date": string | null,
  "payment_type": "Online/UPI" | "Cash on delivery" | null,
  "payment_status": "paid" | "unpaid" | "unknown",
  "items": [{ "product": string, "size": string | null, "quantity": number | null, "price": number | null }],
  "ambiguous_fields": string[],
  "conflicts": string[],
  "missing_fields": string[],
  "confidence": { [field: string]: number },
  "source_text": string
}`;

const REQUIRED_REVIEW_FIELDS = ['customer_name', 'phone', 'product', 'total_price'];

function safeParseJsonResponse(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

function normalizeExtractionResult(raw, fallbackSourceText = '') {
  const obj = raw && typeof raw === 'object' ? raw : {};

  const strOrNull = (val) => {
    if (typeof val !== 'string') return null;
    const t = val.trim();
    return t ? t : null;
  };

  const numOrNull = (val) => {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(String(val).replace(/,/g, ''));
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  };

  let phone = strOrNull(obj.phone);
  if (phone) {
    const normalized = normalizeIndianPhone(phone);
    phone = /^[6-9]\d{9}$/.test(normalized) ? normalized : null;
  }

  if (/\b[6-9]\d[xX]{6}\d{2}\b/.test(fallbackSourceText) && !/[6-9]\d{9}/.test(fallbackSourceText)) phone = null;
  const address = strOrNull(obj.address);
  let pincode = strOrNull(obj.pincode);
  if (pincode) {
    const pinMatch = pincode.match(/\b([1-9]\d{5})\b/);
    pincode = pinMatch ? pinMatch[1] : null;
  } else if (address) {
    pincode = extractPincode(address);
  }

  const paymentRaw = String(obj.payment_status || 'unknown').toLowerCase();
  const paymentStatus = ['paid', 'unpaid', 'unknown'].includes(paymentRaw) ? paymentRaw : 'unknown';

  const paymentTypeRaw = strOrNull(obj.payment_type);
  let paymentType = null;
  if (paymentTypeRaw && /cod|cash/i.test(paymentTypeRaw)) paymentType = 'Cash on delivery';
  else if (paymentTypeRaw && /upi|online|gpay|paytm|phonepe/i.test(paymentTypeRaw)) paymentType = 'Online/UPI';

  const normalized = {
    customer_name: strOrNull(obj.customer_name),
    phone,
    product: strOrNull(obj.product),
    size: strOrNull(obj.size),
    quantity: numOrNull(obj.quantity),
    total_price: numOrNull(obj.total_price),
    address,
    pincode,
    delivery_instructions: strOrNull(obj.delivery_instructions),
    order_date: strOrNull(obj.order_date),
    payment_type: paymentType,
    payment_status: paymentStatus,
    items: Array.isArray(obj.items) ? obj.items.slice(0, 20) : [],
    ambiguous_fields: Array.isArray(obj.ambiguous_fields) ? obj.ambiguous_fields.map(String) : [],
    conflicts: Array.isArray(obj.conflicts) ? obj.conflicts.map(String) : [],
    missing_fields: [],
    confidence: {},
    source_text: strOrNull(obj.source_text) || String(fallbackSourceText || '')
  };

  const missingSet = new Set(Array.isArray(obj.missing_fields) ? obj.missing_fields.map(String) : []);
  for (const field of REQUIRED_REVIEW_FIELDS) {
    if (normalized[field] === null) missingSet.add(field);
    else missingSet.delete(field);
  }
  if (normalized.address === null) missingSet.add('address');
  normalized.missing_fields = Array.from(missingSet);

  if (obj.confidence && typeof obj.confidence === 'object') {
    for (const [k, v] of Object.entries(obj.confidence)) {
      const score = Number(v);
      if (Number.isFinite(score)) {
        normalized.confidence[k] = Math.max(0, Math.min(1, Number(score.toFixed(2))));
      }
    }
  }

  return normalized;
}

async function callGemini({ promptText, images = [], cfg, fetchImpl = fetch }) {
  if (!cfg.geminiApiKey) {
    throw new AppError(
      503,
      'AI_NOT_CONFIGURED',
      'Gemini AI is not configured on the server. Set GEMINI_API_KEY in environment variables.'
    );
  }

  const model = images.length > 0 ? cfg.geminiVisionModel : cfg.geminiTextModel;
  const parts = [{ text: promptText }];
  for (const img of images) {
    parts.push({
      inline_data: {
        mime_type: img.mimeType,
        data: img.base64
      }
    });
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const timeoutMs = images.length > 0 ? 22000 : 14000;
  const response = await fetchImpl(url, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'x-goog-api-key':cfg.geminiApiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: EXTRACTION_SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 4096,
        responseMimeType: 'application/json'
      }
    })
  }).catch(() => {
    throw new AppError(502,'AI_UNAVAILABLE','Could not reach the chat reader. Try again later or enter the order manually.');
  });

  if (response.status === 429 || response.status === 503) {
    throw new AppError(503,'AI_BUSY','The chat reader is busy. Wait a minute or use manual entry.');
  }
  if (!response.ok) {
    throw new AppError(502,'AI_PROVIDER_ERROR','Chat reading is unavailable. Enter the order manually.');
  }

  let json;
  try {
    json = await response.json();
  } catch {
    throw new AppError(502, 'AI_PARSE_ERROR', 'Could not read AI response. Enter the order manually or retry.');
  }
  const textOut = json?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!textOut) {
    throw new AppError(502, 'AI_EMPTY_RESPONSE', 'Gemini returned an empty response.');
  }
  try {
    return safeParseJsonResponse(textOut);
  } catch {
    throw new AppError(502, 'AI_PARSE_ERROR', 'Could not parse AI extraction output. Enter the order manually.');
  }
}

function createAiExtractor(deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const customCall = deps.providerCall || null;

  async function extractFromText({ text, channel = 'auto', cfg }) {
    const promptText = `Channel hint: ${channel}\nExtract order details from this customer chat:\n\n${text}`;
    const raw = customCall
      ? await customCall({ promptText, images: [], cfg })
      : await callGemini({ promptText, images: [], cfg, fetchImpl });
    return normalizeExtractionResult(raw, text);
  }

  async function extractFromImages({ images, channel = 'auto', cfg }) {
    const promptText = `Channel hint: ${channel}\nRead all ${images.length} screenshot(s) in sequence, perform accurate OCR (English/Tamil), and extract the structured order JSON.`;
    const raw = customCall
      ? await customCall({ promptText, images, cfg })
      : await callGemini({ promptText, images, cfg, fetchImpl });
    return normalizeExtractionResult(raw, '');
  }

  return { extractFromText, extractFromImages };
}

module.exports = {
  EXTRACTION_SYSTEM_PROMPT,
  safeParseJsonResponse,
  normalizeExtractionResult,
  createAiExtractor
};
