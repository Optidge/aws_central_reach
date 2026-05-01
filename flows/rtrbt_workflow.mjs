import { createHash } from "node:crypto";
import {
  getObjectById,
  updateObjectProperties,
} from "../lib/hubspot.mjs";
import {
  putSuccessState,
  putFailState,
  clearFailState,
} from "../lib/dynamo.mjs";
import {
  getCrToken,
  putContactMetadataField,
  sanitizePayloadForLog,
} from "../lib/centralreach.mjs";

const CR_BASE_URL =
  process.env.CR_BASE_URL || "https://partners-api.centralreach.com/enterprise/v1";

const HS_OBJECT_TYPE_ID_TEST =
  process.env.HS_BT_RBT_OBJECT_TYPE_ID || "2-55656309";

const HUBSPOT_PORTAL_ID_TEST =
  process.env.HUBSPOT_PORTAL_ID_TEST || "50850427";

const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || "30000");
const WORK_ADDRESS_FIELD_ID = 133819;
const HUBSPOT_LINK_TO_RT_RBT_FIELD_ID = 138703;

const DEBUG_CONFIG = {
  verbose: String(process.env.DEBUG_VERBOSE_LOGS || "").toLowerCase() === "true",
  fullPayload:
    String(process.env.DEBUG_FULL_PAYLOAD_LOGS || "").toLowerCase() === "true",
};

const CR_EMPLOYEE_LABELS = {
  ALL_EMPLOYEES: 1052618,
  BT_NY: 1052630,
  RBT_NY: 1052631,
  CLINICAL: 1052643,
  NY_EMPLOYEE: 1107685,
  CO_EMPLOYEE: 1107687,
  RBT_CO: 1107692,
};

const MANAGED_EMPLOYEE_STATE_LABEL_IDS = new Set([
  CR_EMPLOYEE_LABELS.BT_NY,
  CR_EMPLOYEE_LABELS.RBT_NY,
  CR_EMPLOYEE_LABELS.CLINICAL,
  CR_EMPLOYEE_LABELS.NY_EMPLOYEE,
  CR_EMPLOYEE_LABELS.CO_EMPLOYEE,
  CR_EMPLOYEE_LABELS.RBT_CO,
]);

const BLOCKED_CREATE_MESSAGE =
  "PUT_ONLY_MODE enabled: create disabled until sandbox. Provide an existing employee_id or disable PUT_ONLY_MODE + enable ALLOW_EMPLOYEE_CREATE.";

const HS_PROPERTIES = [
  "hs_object_id",
  "employee_id",
  "hs_lastmodifieddate",
  "updated_by_integration",
  "integration_last_write",
  "last_sync_hash",
  "last_sync_at",
  "last_sync_status",
  "last_sync_error",
  "bt_name",
  "date_of_birth",
  "gender",
  "email",
  "street_home",
  "home_apt",
  "location_city",
  "location_home",
  "postal_code",
  "postal_code_home",
  "employee_phone",
  "bt_rbt_type",
  "street_address__work_",
  "city__work_",
  "state__work_",
  "postal_code__work_",
  "central_reach_link_to_rt_rbt",
];

function logInfo(message, meta = {}) {
  console.log(
    JSON.stringify({
      level: "info",
      timestamp: new Date().toISOString(),
      message,
      ...meta,
    })
  );
}

function logError(message, meta = {}) {
  console.error(
    JSON.stringify({
      level: "error",
      timestamp: new Date().toISOString(),
      message,
      ...meta,
    })
  );
}

function safeString(value, max = 900) {
  if (value == null) return null;
  const str = typeof value === "string" ? value : JSON.stringify(value);
  return str.length > max ? `${str.slice(0, max)}...(truncated)` : str;
}

function redactPotentialPhi(str) {
  if (!str) return str;

  let out = str.replace(
    /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
    "[REDACTED_EMAIL]"
  );

  out = out.replace(
    /\b(\+?1[-.\s]?)?(\(?\d{3}\)?)[-.\s]?\d{3}[-.\s]?\d{4}\b/g,
    "[REDACTED_PHONE]"
  );

  return out;
}

function sanitizeDebugValue(key, value) {
  if (DEBUG_CONFIG.fullPayload) return value;
  if (value == null) return value;

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDebugValue(key, item));
  }

  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeDebugValue(k, v);
    }
    return out;
  }

  const normalizedKey = String(key || "").toLowerCase();
  const isSensitiveKey =
    /(name|email|address|street|city|postal|zip|phone|birth|dob)/.test(
      normalizedKey
    );

  if (isSensitiveKey) return "[REDACTED]";

  if (typeof value === "string") {
    return redactPotentialPhi(safeString(value, 120));
  }

  return value;
}

function debugLog(message, meta = {}) {
  if (!DEBUG_CONFIG.verbose) return;
  logInfo(message, sanitizeDebugValue("meta", meta));
}

function toErrorMeta(error) {
  return {
    errorName: error?.name || "Error",
    errorCode: error?.code || null,
    errorMessage: redactPotentialPhi(safeString(error?.message, 900)),
    errorStack: safeString(error?.stack, 1200),
    httpStatus: error?.httpStatus || error?.status || null,
    responseDataSnippet: redactPotentialPhi(
      safeString(error?.responseData, 1200)
    ),
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetriableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

async function withRetry(fn, options = {}) {
  const maxRetries = Number.isInteger(options.maxRetries)
    ? options.maxRetries
    : 3;
  const maxAttempts = maxRetries + 1;
  const baseDelayMs = options.baseDelayMs || 250;
  const maxDelayMs = options.maxDelayMs || 5000;
  const onRetry = options.onRetry;

  let attempt = 0;
  while (attempt < maxAttempts) {
    attempt += 1;
    try {
      return await fn();
    } catch (err) {
      const status = err?.httpStatus || err?.status || null;
      const shouldRetry = isRetriableStatus(status);
      const isLastAttempt = attempt >= maxAttempts;
      if (!shouldRetry || isLastAttempt) throw err;

      const jitter = Math.floor(Math.random() * 150);
      const delayMs = Math.min(
        baseDelayMs * 2 ** (attempt - 1) + jitter,
        maxDelayMs
      );
      if (typeof onRetry === "function") {
        onRetry({ attempt, status, delayMs });
      }
      await sleep(delayMs);
    }
  }

  throw new Error("Retry loop exited unexpectedly.");
}

async function parseJsonResponse(response) {
  const text = await response.text();

  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text };
  }
}

function buildCrHeaders({ token, apiKey }) {
  return {
    Authorization: `Bearer ${token}`,
    "x-api-key": apiKey,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
}

async function crRequestDetailed(
  path,
  { method = "GET", token, apiKey, body } = {}
) {
  const url = `${CR_BASE_URL}${path}`;

  const response = await fetch(url, {
    method,
    headers: buildCrHeaders({ token, apiKey }),
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const data = await parseJsonResponse(response);

  if (!response.ok) {
    const error = new Error(
      `CentralReach request failed: ${method} ${path} ${response.status} ${response.statusText}`
    );
    error.httpStatus = response.status;
    error.status = response.status;
    error.responseData = data;
    throw error;
  }

  return {
    status: response.status,
    data,
  };
}

function trimOrNull(value) {
  const s = String(value ?? "").trim();
  return s ? s : null;
}

function cleanEmail(value) {
  const s = String(value ?? "").trim().toLowerCase();
  return s || null;
}

const US_STATE_NAME_TO_CODE = {
  ALABAMA: "AL",
  ALASKA: "AK",
  ARIZONA: "AZ",
  ARKANSAS: "AR",
  CALIFORNIA: "CA",
  COLORADO: "CO",
  CONNECTICUT: "CT",
  DELAWARE: "DE",
  FLORIDA: "FL",
  GEORGIA: "GA",
  HAWAII: "HI",
  IDAHO: "ID",
  ILLINOIS: "IL",
  INDIANA: "IN",
  IOWA: "IA",
  KANSAS: "KS",
  KENTUCKY: "KY",
  LOUISIANA: "LA",
  MAINE: "ME",
  MARYLAND: "MD",
  MASSACHUSETTS: "MA",
  MICHIGAN: "MI",
  MINNESOTA: "MN",
  MISSISSIPPI: "MS",
  MISSOURI: "MO",
  MONTANA: "MT",
  NEBRASKA: "NE",
  NEVADA: "NV",
  "NEW HAMPSHIRE": "NH",
  "NEW JERSEY": "NJ",
  "NEW MEXICO": "NM",
  "NEW YORK": "NY",
  "NORTH CAROLINA": "NC",
  "NORTH DAKOTA": "ND",
  OHIO: "OH",
  OKLAHOMA: "OK",
  OREGON: "OR",
  PENNSYLVANIA: "PA",
  "RHODE ISLAND": "RI",
  "SOUTH CAROLINA": "SC",
  "SOUTH DAKOTA": "SD",
  TENNESSEE: "TN",
  TEXAS: "TX",
  UTAH: "UT",
  VERMONT: "VT",
  VIRGINIA: "VA",
  WASHINGTON: "WA",
  "WEST VIRGINIA": "WV",
  WISCONSIN: "WI",
  WYOMING: "WY",
  "DISTRICT OF COLUMBIA": "DC",
};

function normalizeStateProvince(value) {
  const s = String(value || "").trim();
  if (!s) return null;

  if (/^[A-Za-z]{2}$/.test(s)) return s.toUpperCase();

  const normalizedName = s.replace(/\./g, "").replace(/\s+/g, " ").toUpperCase();
  return US_STATE_NAME_TO_CODE[normalizedName] || null;
}

function normalizePhone(value) {
  const digits = String(value ?? "").replace(/\D+/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return digits.slice(-10);
  if (digits.length === 10) return digits;
  return digits || null;
}

function normalizeDateOfBirth(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;

  const yyyyMmDd = /^(\d{4})-(\d{2})-(\d{2})$/;
  if (yyyyMmDd.test(raw)) return raw;

  const parsed = new Date(raw);
  if (!Number.isFinite(parsed.getTime())) return null;

  return parsed.toISOString().slice(0, 10);
}

function mapGender(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "male" || normalized === "m") return "Male";
  if (normalized === "female" || normalized === "f") return "Female";
  return null;
}

function normalizeBtRbtType(value) {
  const s = String(value ?? "").trim().toUpperCase();
  if (s === "BT" || s === "RBT") return s;
  return null;
}

function normalizeStateForEmployeeLabels(value) {
  const s = String(value ?? "").trim();
  if (!s) return null;
  if (/^[A-Za-z]{2}$/.test(s)) return s.toUpperCase();

  const upper = s.replace(/\./g, "").replace(/\s+/g, " ").toUpperCase();
  if (upper === "NEW YORK") return "NY";
  if (upper === "COLORADO") return "CO";
  return null;
}

function requiredEmployeeLabelIds({ btRbtType, stateCode }) {
  const labels = [CR_EMPLOYEE_LABELS.ALL_EMPLOYEES];

  if (stateCode === "NY") {
    labels.push(
      CR_EMPLOYEE_LABELS.BT_NY,
      CR_EMPLOYEE_LABELS.CLINICAL,
      CR_EMPLOYEE_LABELS.NY_EMPLOYEE
    );
    if (btRbtType === "RBT") labels.push(CR_EMPLOYEE_LABELS.RBT_NY);
    return labels;
  }

  if (stateCode === "CO" && btRbtType === "BT") {
    labels.push(
      CR_EMPLOYEE_LABELS.CLINICAL,
      CR_EMPLOYEE_LABELS.CO_EMPLOYEE,
      CR_EMPLOYEE_LABELS.RBT_CO
    );
  }

  return labels;
}

function splitBtName(value) {
  const full = String(value ?? "").trim();
  if (!full) return { firstName: null, lastName: null };

  const parts = full.split(/\s+/).filter(Boolean);
  if (!parts.length) return { firstName: null, lastName: null };

  return {
    firstName: parts[0] || null,
    lastName: parts.length > 1 ? parts.slice(1).join(" ") : null,
  };
}

function buildWorkAddress(props) {
  const street = trimOrNull(props?.street_address__work_);
  const city = trimOrNull(props?.city__work_);
  const state = trimOrNull(props?.state__work_);
  const zip = trimOrNull(props?.postal_code__work_);

  const line1 = [street, city].filter(Boolean).join(", ");
  const line2 = [state, zip].filter(Boolean).join(" ");

  return [line1, line2].filter(Boolean).join(", ") || null;
}

function buildHubspotRtRbtUrl(hsObjectId, objectTypeId) {
  const id = String(hsObjectId || "").trim();
  const hsType = String(objectTypeId || "").trim();
  if (!id || !hsType) return null;

  return `https://app.hubspot.com/contacts/${HUBSPOT_PORTAL_ID_TEST}/record/${hsType}/${id}`;
}

function buildCentralReachContactUrl(contactId) {
  const id = String(contactId || "").trim();
  if (!id) return null;
  return `https://members.centralreach.com/#contacts/details/?id=${id}`;
}

function pruneUndefined(value) {
  if (Array.isArray(value)) return value.map((v) => pruneUndefined(v));

  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value)) {
      const next = pruneUndefined(value[key]);
      if (next !== undefined) out[key] = next;
    }
    return out;
  }

  return value;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
    .join(",")}}`;
}

function hashPayload(value) {
  return createHash("sha256")
    .update(stableStringify(pruneUndefined(value)))
    .digest("hex");
}

function isFreshEnough(properties) {
  const integrationLastWrite = properties?.integration_last_write;
  if (!integrationLastWrite) return true;

  const hsLast = new Date(properties?.hs_lastmodifieddate).getTime();
  const lastWrite = new Date(integrationLastWrite).getTime();

  if (!Number.isFinite(hsLast) || !Number.isFinite(lastWrite)) return true;
  return hsLast > lastWrite;
}

function truncateSafeErrorMessage(error) {
  const msg = toErrorMeta(error)?.errorMessage || "unknown_error";
  return String(msg).slice(0, 500);
}

function buildEmployeePayload({ objectId, properties }) {
  const { firstName, lastName } = splitBtName(properties?.bt_name);

  return {
    externalSystemId: String(properties?.hs_object_id || objectId),
    firstName,
    lastName,
    gender: mapGender(properties?.gender),
    dateOfBirth: normalizeDateOfBirth(properties?.date_of_birth),
    primaryEmail: cleanEmail(properties?.email),
    addressLine1: trimOrNull(properties?.street_home),
    addressLine2: trimOrNull(properties?.home_apt),
    city: trimOrNull(properties?.location_city),
    stateProvince: normalizeStateProvince(properties?.location_home),
    zipPostalCode:
      trimOrNull(properties?.postal_code_home) ||
      trimOrNull(properties?.postal_code),
    phoneCell: normalizePhone(properties?.employee_phone),
  };
}

function normalizeExistingEmployeeId(value) {
  const s = String(value ?? "").trim();
  return s || null;
}

function extractCrContactId(data) {
  const candidates = [
    data?.contactId,
    data?.id,
    data?.contact?.contactId,
    data?.contact?.id,
    data?.employee?.contactId,
    data?.employee?.id,
    data?.result?.contactId,
    data?.result?.id,
    data?.importEmployeeReturn?.contactId,
    data?.importEmployeeReturn?.id,
  ];

  for (const candidate of candidates) {
    if (candidate != null && String(candidate).trim() !== "") {
      return String(candidate);
    }
  }

  return null;
}

function responseLooksNotFound(data) {
  const text = [
    data?.message,
    data?.responseStatus?.message,
    ...(Array.isArray(data?.responseStatus?.errors)
      ? data.responseStatus.errors.map(
          (e) => `${e?.message ?? ""} ${e?.errorCode ?? ""}`
        )
      : []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return /not\s*found|no\s*match|unable\s*to\s*find/.test(text);
}

function extractLabelIdsFromResponse(data) {
  const labels = Array.isArray(data?.labels) ? data.labels : [];
  return labels
    .map((label) => Number(label?.labelId ?? label?.id ?? label))
    .filter((id) => Number.isFinite(id));
}

function mergeUniqueNumericIds(values) {
  return Array.from(
    new Set(
      values
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value))
    )
  );
}

function sameNumericIdSet(left, right) {
  const a = mergeUniqueNumericIds(left).sort((x, y) => x - y);
  const b = mergeUniqueNumericIds(right).sort((x, y) => x - y);

  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }

  return true;
}

function logCrOutboundRequest({
  operation,
  objectId,
  method,
  url,
  payload,
  contactId = null,
  fieldId = null,
}) {
  logInfo("RT/RBT workflow CR outbound request", {
    operation,
    objectId: String(objectId),
    ...(contactId ? { contactId: String(contactId) } : {}),
    ...(fieldId ? { fieldId } : {}),
    method,
    url,
    payload: sanitizePayloadForLog(payload),
  });
}

function readCrExternalSystemId(data) {
  const candidates = [
    data?.externalSystemId,
    data?.ExternalSystemId,
    data?.employee?.externalSystemId,
    data?.employee?.ExternalSystemId,
    data?.contact?.externalSystemId,
    data?.contact?.ExternalSystemId,
    data?.result?.externalSystemId,
    data?.result?.ExternalSystemId,
  ];

  for (const v of candidates) {
    if (v != null && String(v).trim() !== "") return String(v).trim();
  }
  return null;
}

function readCrPrimaryEmail(data) {
  const candidates = [
    data?.primaryEmail,
    data?.PrimaryEmail,
    data?.employee?.primaryEmail,
    data?.employee?.PrimaryEmail,
    data?.contact?.primaryEmail,
    data?.contact?.PrimaryEmail,
    data?.result?.primaryEmail,
    data?.result?.PrimaryEmail,
  ];

  for (const v of candidates) {
    if (v != null && String(v).trim() !== "") {
      return String(v).trim().toLowerCase();
    }
  }
  return null;
}

async function fetchHubspotObject({ hubspotToken, objectTypeId, objectId }) {
  return getObjectById(hubspotToken, objectTypeId, objectId, HS_PROPERTIES);
}

async function writebackHubspot({
  hubspotToken,
  objectTypeId,
  objectId,
  properties,
}) {
  return updateObjectProperties(hubspotToken, objectTypeId, objectId, properties);
}

async function fetchCrEmployeeByContactId({
  crToken,
  crApiKey,
  contactId,
  objectId,
}) {
  logCrOutboundRequest({
    operation: "cr.employee.getByContactId",
    objectId,
    contactId,
    method: "GET",
    url: `${CR_BASE_URL}/contacts/employee/${contactId}`,
    payload: null,
  });

  const response = await crRequestDetailed(`/contacts/employee/${contactId}`, {
    method: "GET",
    token: crToken,
    apiKey: crApiKey,
  });

  return response?.data || {};
}

function buildContactIdSafePayload(basePayload, existingCrEmployee) {
  const payload = { ...basePayload };
  const existingExternalSystemId = readCrExternalSystemId(existingCrEmployee);
  const existingPrimaryEmail = readCrPrimaryEmail(existingCrEmployee);

  if (existingExternalSystemId) payload.externalSystemId = existingExternalSystemId;
  if (existingPrimaryEmail) payload.primaryEmail = existingPrimaryEmail;

  return {
    payload,
    preservedExternalSystemId: Boolean(existingExternalSystemId),
    preservedPrimaryEmail: Boolean(existingPrimaryEmail),
  };
}

async function putEmployeeByContactId({
  crToken,
  crApiKey,
  contactId,
  employeePayload,
  objectId,
}) {
  logCrOutboundRequest({
    operation: "cr.employee.updateByContactId",
    objectId,
    contactId,
    method: "PUT",
    url: `${CR_BASE_URL}/contacts/employee/${contactId}`,
    payload: employeePayload,
  });

  await crRequestDetailed(`/contacts/employee/${contactId}`, {
    method: "PUT",
    token: crToken,
    apiKey: crApiKey,
    body: employeePayload,
  });

  return { operation: "update", contactId: String(contactId) };
}

async function putEmployeeByExternalId({
  crToken,
  crApiKey,
  employeePayload,
  objectId,
}) {
  try {
    logCrOutboundRequest({
      operation: "cr.employee.updateByExternalSystemId",
      objectId,
      method: "PUT",
      url: `${CR_BASE_URL}/contacts/employee/byExternalSystemId`,
      payload: employeePayload,
    });

    const response = await crRequestDetailed(
      `/contacts/employee/byExternalSystemId`,
      {
        method: "PUT",
        token: crToken,
        apiKey: crApiKey,
        body: employeePayload,
      }
    );

    const contactId = extractCrContactId(response?.data);

    if (!contactId && responseLooksNotFound(response?.data)) {
      return { found: false, contactId: null };
    }

    if (!contactId) {
      const err = new Error(
        "missing_contact_id_from_byExternalSystemId_response"
      );
      err.responseData = response?.data;
      throw err;
    }

    return { found: true, contactId };
  } catch (error) {
    if (error?.httpStatus === 404) {
      return { found: false, contactId: null };
    }
    throw error;
  }
}

async function createEmployee({
  crToken,
  crApiKey,
  employeePayload,
  objectId,
}) {
  const createPayload = {
    ...employeePayload,
    ContactForm: "Behavior Technician NY",
  };

  logCrOutboundRequest({
    operation: "cr.employee.create",
    objectId,
    method: "POST",
    url: `${CR_BASE_URL}/contacts/employee`,
    payload: createPayload,
  });

  const response = await crRequestDetailed(`/contacts/employee`, {
    method: "POST",
    token: crToken,
    apiKey: crApiKey,
    body: createPayload,
  });

  const contactId = extractCrContactId(response?.data);

  return {
    operation: "create",
    contactId,
  };
}

async function putWorkAddressMetadata({
  crToken,
  crApiKey,
  contactId,
  workAddress,
  objectId,
}) {
  if (!workAddress) return;

  logCrOutboundRequest({
    operation: "cr.metadata.updateField",
    objectId,
    contactId,
    fieldId: WORK_ADDRESS_FIELD_ID,
    method: "PUT",
    url: `${CR_BASE_URL}/contacts/${contactId}/metadata/${WORK_ADDRESS_FIELD_ID}`,
    payload: { inputValue: String(workAddress).trim() },
  });

  await putContactMetadataField({
    contactId,
    fieldId: WORK_ADDRESS_FIELD_ID,
    value: workAddress,
    crToken,
    crApiKey,
    fieldType: "Input",
    logContext: {
      workflow: "rtbt",
      objectId: String(objectId),
    },
  });
}

async function putHubspotRtRbtLinkMetadata({
  crToken,
  crApiKey,
  contactId,
  hubspotRecordUrl,
  objectId,
}) {
  if (!hubspotRecordUrl) return;

  logCrOutboundRequest({
    operation: "cr.metadata.updateField",
    objectId,
    contactId,
    fieldId: HUBSPOT_LINK_TO_RT_RBT_FIELD_ID,
    method: "PUT",
    url: `${CR_BASE_URL}/contacts/${contactId}/metadata/${HUBSPOT_LINK_TO_RT_RBT_FIELD_ID}`,
    payload: { inputValue: String(hubspotRecordUrl).trim() },
  });

  await putContactMetadataField({
    contactId,
    fieldId: HUBSPOT_LINK_TO_RT_RBT_FIELD_ID,
    value: hubspotRecordUrl,
    crToken,
    crApiKey,
    fieldType: "Input",
    logContext: {
      workflow: "rtbt",
      objectId: String(objectId),
    },
  });
}

async function getContactLabelIds({
  crToken,
  crApiKey,
  contactId,
  objectId,
}) {
  logCrOutboundRequest({
    operation: "cr.labels.list",
    objectId,
    contactId,
    method: "GET",
    url: `${CR_BASE_URL}/contacts/${contactId}/labels`,
    payload: null,
  });

  const response = await crRequestDetailed(`/contacts/${contactId}/labels`, {
    method: "GET",
    token: crToken,
    apiKey: crApiKey,
  });

  return extractLabelIdsFromResponse(response?.data);
}

async function postContactLabels({
  crToken,
  crApiKey,
  contactId,
  labelIds,
  objectId,
}) {
  const normalizedLabelIds = mergeUniqueNumericIds(labelIds);
  if (!normalizedLabelIds.length) return { operation: "skip_empty" };

  const primaryBody = {
    labels: normalizedLabelIds.map((labelId) => ({ labelId })),
  };

  logCrOutboundRequest({
    operation: "cr.labels.update",
    objectId,
    contactId,
    method: "POST",
    url: `${CR_BASE_URL}/contacts/${contactId}/labels`,
    payload: primaryBody,
  });

  try {
    await crRequestDetailed(`/contacts/${contactId}/labels`, {
      method: "POST",
      token: crToken,
      apiKey: crApiKey,
      body: primaryBody,
    });

    return { operation: "updated", bodyShape: "labels[]" };
  } catch (error) {
    if (error?.httpStatus !== 400) throw error;

    const fallbackBody = { labelIds: normalizedLabelIds };

    logInfo("rtbt_labels_body_fallback", {
      objectId: String(objectId),
      contactId: String(contactId),
      fromBodyShape: "labels[]",
      toBodyShape: "labelIds[]",
    });

    logCrOutboundRequest({
      operation: "cr.labels.update.fallback",
      objectId,
      contactId,
      method: "POST",
      url: `${CR_BASE_URL}/contacts/${contactId}/labels`,
      payload: fallbackBody,
    });

    await crRequestDetailed(`/contacts/${contactId}/labels`, {
      method: "POST",
      token: crToken,
      apiKey: crApiKey,
      body: fallbackBody,
    });

    return { operation: "updated", bodyShape: "labelIds[]" };
  }
}

async function syncEmployeeLabels({
  crToken,
  crApiKey,
  contactId,
  btRbtType,
  stateCode,
  objectId,
}) {
  const requiredLabelIds = requiredEmployeeLabelIds({ btRbtType, stateCode });
  const existingLabelIds = await getContactLabelIds({
    crToken,
    crApiKey,
    contactId,
    objectId,
  });

  const existingUnmanaged = existingLabelIds.filter(
    (id) => !MANAGED_EMPLOYEE_STATE_LABEL_IDS.has(Number(id))
  );

  const desiredLabelIds = mergeUniqueNumericIds([
    ...existingUnmanaged,
    ...requiredLabelIds,
  ]);

  debugLog("rtbt_label_decision_snapshot", {
    objectId: String(objectId),
    contactId: String(contactId),
    btRbtType,
    stateCode,
    requiredLabelIds,
    existingLabelIds,
    existingUnmanagedLabelIds: existingUnmanaged,
    desiredLabelIds,
  });

  if (sameNumericIdSet(existingLabelIds, desiredLabelIds)) {
    return {
      operation: "noop",
      btRbtType,
      stateCode,
      requiredCount: requiredLabelIds.length,
      existingCount: existingLabelIds.length,
      desiredCount: desiredLabelIds.length,
    };
  }

  const postResult = await postContactLabels({
    crToken,
    crApiKey,
    contactId,
    labelIds: desiredLabelIds,
    objectId,
  });

  return {
    operation: postResult.operation,
    bodyShape: postResult.bodyShape || null,
    btRbtType,
    stateCode,
    requiredCount: requiredLabelIds.length,
    existingCount: existingLabelIds.length,
    desiredCount: desiredLabelIds.length,
  };
}

async function processOneRecord({
  objectId,
  objectTypeId,
  secrets,
  crToken,
  allowEmployeeCreate,
  putOnlyMode,
}) {
  const hsRecord = await fetchHubspotObject({
    hubspotToken: secrets.HUBSPOT_PRIVATE_APP_TOKEN,
    objectTypeId,
    objectId,
  });

  const props = hsRecord?.properties || {};
  const now = new Date().toISOString();
  const hubspotRecordUrl = buildHubspotRtRbtUrl(
    props?.hs_object_id || objectId,
    objectTypeId
  );

  const employeePayload = buildEmployeePayload({
    objectId,
    properties: props,
  });

  const btRbtType = normalizeBtRbtType(props?.bt_rbt_type);
  const stateCodeForLabels = normalizeStateForEmployeeLabels(
    props?.location_home || employeePayload?.stateProvince
  );

  debugLog("rtbt_hs_source_snapshot", {
    objectId: String(objectId),
    source: {
      bt_name: props?.bt_name,
      date_of_birth: props?.date_of_birth,
      email: props?.email,
      street_home: props?.street_home,
      home_apt: props?.home_apt,
      location_city: props?.location_city,
      location_home: props?.location_home,
      postal_code_home: props?.postal_code_home,
      employee_phone: props?.employee_phone,
      bt_rbt_type: props?.bt_rbt_type,
      street_address__work_: props?.street_address__work_,
      city__work_: props?.city__work_,
      state__work_: props?.state__work_,
      postal_code__work_: props?.postal_code__work_,
    },
  });

  debugLog("rtbt_mapped_payload_snapshot", {
    objectId: String(objectId),
    outboundEmployeePayload: employeePayload,
    derived: {
      btRbtType,
      stateCodeForLabels,
    },
  });

  let contactId = normalizeExistingEmployeeId(props?.employee_id);
  let contactIdPayload = null;

  if (contactId) {
    const existingCrEmployee = await fetchCrEmployeeByContactId({
      crToken,
      crApiKey: secrets.CR_API_KEY,
      contactId,
      objectId,
    });

    const safePayload = buildContactIdSafePayload(
      employeePayload,
      existingCrEmployee
    );
    contactIdPayload = safePayload.payload;

    logInfo("rtbt_contactid_identifier_preserve", {
      objectId: String(objectId),
      contactId: String(contactId),
      preservedExternalSystemId: safePayload.preservedExternalSystemId,
      preservedPrimaryEmail: safePayload.preservedPrimaryEmail,
    });
  }

  const workAddress = buildWorkAddress(props);

  const desiredHash = hashPayload({
    employee: contactIdPayload || employeePayload,
    workAddress: workAddress || "",
  });

  debugLog("rtbt_payload_selected_for_cr", {
    objectId: String(objectId),
    hasContactId: Boolean(contactId),
    selectedPayload: contactIdPayload || employeePayload,
    desiredHash,
  });

  const previousHash = String(props?.last_sync_hash || "");

  const baseProcessed = {
    objectId: String(objectId),
    externalSystemId: employeePayload.externalSystemId,
  };

  if (!isFreshEnough(props)) {
    await writebackHubspot({
      hubspotToken: secrets.HUBSPOT_PRIVATE_APP_TOKEN,
      objectTypeId,
      objectId,
      properties: {
        last_sync_status: "noop",
        last_sync_at: now,
        last_sync_error: "",
      },
    });

    return {
      ...baseProcessed,
      operation: "noop",
      employee_id: normalizeExistingEmployeeId(props?.employee_id),
    };
  }

  if (previousHash && previousHash === desiredHash) {
    await writebackHubspot({
      hubspotToken: secrets.HUBSPOT_PRIVATE_APP_TOKEN,
      objectTypeId,
      objectId,
      properties: {
        last_sync_status: "noop",
        last_sync_at: now,
        last_sync_error: "",
      },
    });

    return {
      ...baseProcessed,
      operation: "noop",
      employee_id: normalizeExistingEmployeeId(props?.employee_id),
    };
  }

  let operation = "update";

  if (contactId) {
    const byIdResult = await withRetry(
      () =>
        putEmployeeByContactId({
          crToken,
          crApiKey: secrets.CR_API_KEY,
          contactId,
          employeePayload: contactIdPayload || employeePayload,
          objectId,
        }),
      {
        onRetry: ({ attempt, status, delayMs }) =>
          logInfo("Retrying API call", {
            operation: "cr.employee.updateByContactId",
            attempt,
            status: status || null,
            delayMs,
            objectId: String(objectId),
            contactId: String(contactId),
          }),
      }
    );

    operation = byIdResult.operation;
  } else {
    const byExternalResult = await withRetry(
      () =>
        putEmployeeByExternalId({
          crToken,
          crApiKey: secrets.CR_API_KEY,
          employeePayload,
          objectId,
        }),
      {
        onRetry: ({ attempt, status, delayMs }) =>
          logInfo("Retrying API call", {
            operation: "cr.employee.updateByExternalSystemId",
            attempt,
            status: status || null,
            delayMs,
            objectId: String(objectId),
            externalSystemId: employeePayload.externalSystemId,
          }),
      }
    );

    if (byExternalResult.found) {
      operation = "update";
      contactId = byExternalResult.contactId || null;
    } else {
      if (putOnlyMode) {
        await writebackHubspot({
          hubspotToken: secrets.HUBSPOT_PRIVATE_APP_TOKEN,
          objectTypeId,
          objectId,
          properties: {
            last_sync_status: "blocked",
            last_sync_error: BLOCKED_CREATE_MESSAGE,
            last_sync_at: now,
          },
        });

        return { ...baseProcessed, operation: "blocked" };
      }

      if (!allowEmployeeCreate) {
        await writebackHubspot({
          hubspotToken: secrets.HUBSPOT_PRIVATE_APP_TOKEN,
          objectTypeId,
          objectId,
          properties: {
            last_sync_status: "blocked",
            last_sync_error:
              "ALLOW_EMPLOYEE_CREATE is false: create disabled. Enable ALLOW_EMPLOYEE_CREATE or provide an existing employee_id.",
            last_sync_at: now,
          },
        });

        return { ...baseProcessed, operation: "blocked" };
      }

      const createResult = await withRetry(
        () =>
          createEmployee({
            crToken,
            crApiKey: secrets.CR_API_KEY,
            employeePayload,
            objectId,
          }),
        {
          onRetry: ({ attempt, status, delayMs }) =>
            logInfo("Retrying API call", {
              operation: "cr.employee.create",
              attempt,
              status: status || null,
              delayMs,
              objectId: String(objectId),
              externalSystemId: employeePayload.externalSystemId,
            }),
        }
      );

      operation = createResult.operation;
      contactId = createResult.contactId;
    }
  }

  if (contactId && workAddress) {
    await withRetry(
      () =>
        putWorkAddressMetadata({
          crToken,
          crApiKey: secrets.CR_API_KEY,
          contactId,
          workAddress,
          objectId,
        }),
      {
        onRetry: ({ attempt, status, delayMs }) =>
          logInfo("Retrying API call", {
            operation: "cr.metadata.updateField",
            attempt,
            status: status || null,
            delayMs,
            objectId: String(objectId),
            contactId: String(contactId),
            fieldId: WORK_ADDRESS_FIELD_ID,
          }),
      }
    );
  }

  if (contactId && hubspotRecordUrl) {
    await withRetry(
      () =>
        putHubspotRtRbtLinkMetadata({
          crToken,
          crApiKey: secrets.CR_API_KEY,
          contactId,
          hubspotRecordUrl,
          objectId,
        }),
      {
        onRetry: ({ attempt, status, delayMs }) =>
          logInfo("Retrying API call", {
            operation: "cr.metadata.updateField",
            attempt,
            status: status || null,
            delayMs,
            objectId: String(objectId),
            contactId: String(contactId),
            fieldId: HUBSPOT_LINK_TO_RT_RBT_FIELD_ID,
          }),
      }
    );
  }

  let labelSyncResult = null;

  if (contactId) {
    try {
      labelSyncResult = await withRetry(
        () =>
          syncEmployeeLabels({
            crToken,
            crApiKey: secrets.CR_API_KEY,
            contactId,
            btRbtType,
            stateCode: stateCodeForLabels,
            objectId,
          }),
        {
          onRetry: ({ attempt, status, delayMs }) =>
            logInfo("Retrying API call", {
              operation: "cr.labels.update",
              attempt,
              status: status || null,
              delayMs,
              objectId: String(objectId),
              contactId: String(contactId),
            }),
        }
      );

      logInfo("rtbt_label_sync_complete", {
        objectId: String(objectId),
        contactId: String(contactId),
        ...labelSyncResult,
      });
    } catch (error) {
      const labelErrorMeta = toErrorMeta(error);

      labelSyncResult = {
        operation: "error",
        errorMessage: labelErrorMeta.errorMessage,
        responseDataSnippet: labelErrorMeta.responseDataSnippet || null,
      };

      logError("rtbt_label_sync_failed", {
        objectId: String(objectId),
        contactId: String(contactId),
        ...labelErrorMeta,
      });
    }
  }

  const successProps = {
    last_sync_hash: desiredHash,
    last_sync_status: "success",
    last_sync_error: "",
    last_sync_at: now,
    integration_last_write: now,
    updated_by_integration: true,
  };

  if (contactId) {
    successProps.employee_id = String(contactId);
    successProps.central_reach_link_to_rt_rbt =
      buildCentralReachContactUrl(contactId);
  }

  await writebackHubspot({
    hubspotToken: secrets.HUBSPOT_PRIVATE_APP_TOKEN,
    objectTypeId,
    objectId,
    properties: successProps,
  });

  await putSuccessState("rtbt", objectId, {
    status: "success",
    extra: {
      operation,
      employeeId: contactId ? String(contactId) : null,
      payloadHash: desiredHash,
      labelOperation: labelSyncResult?.operation || null,
    },
  });

  await clearFailState("rtbt", objectId);

  logInfo("rtbt sync complete", {
    objectId: String(objectId),
    employeeId: contactId ? String(contactId) : null,
    operation,
  });

  return {
    ...baseProcessed,
    operation,
    ...(contactId ? { employee_id: String(contactId) } : {}),
    labelSyncResult,
  };
}

export async function runRtRbtWorkflow({
  recordIds = [],
  secrets,
  objectTypeId = HS_OBJECT_TYPE_ID_TEST,
}) {
  if (!secrets?.HUBSPOT_PRIVATE_APP_TOKEN) {
    throw new Error("Missing HUBSPOT_PRIVATE_APP_TOKEN in secrets");
  }

  if (
    !secrets?.CR_CLIENT_ID ||
    !secrets?.CR_CLIENT_SECRET ||
    !secrets?.CR_API_KEY
  ) {
    throw new Error("Missing CentralReach credentials in secrets");
  }

  const normalizedIds = Array.isArray(recordIds)
    ? recordIds.map((id) => String(id)).filter(Boolean)
    : [];

  if (!normalizedIds.length) {
    return {
      skipped: true,
      reason: "no_record_ids",
      processedCount: 0,
      successCount: 0,
      noopCount: 0,
      blockedCount: 0,
      errorCount: 0,
      processed: [],
      errors: [],
    };
  }

  const allowEmployeeCreate =
    String(process.env.ALLOW_EMPLOYEE_CREATE || "").toLowerCase() === "true";
  const putOnlyMode =
    String(process.env.PUT_ONLY_MODE || "true").toLowerCase() !== "false";

  logInfo("rtbt workflow starting", {
    totalQueued: normalizedIds.length,
    hubspotObjectTypeId: objectTypeId,
    allowEmployeeCreate,
    putOnlyMode,
    debugVerboseLogs: DEBUG_CONFIG.verbose,
    debugFullPayloadLogs: DEBUG_CONFIG.fullPayload,
  });

  const crToken = await getCrToken(secrets, {
    logContext: { workflow: "rtbt" },
  });

  const processed = [];
  const errors = [];

  let successCount = 0;
  let noopCount = 0;
  let blockedCount = 0;
  let errorCount = 0;

  for (const objectId of normalizedIds) {
    try {
      const result = await processOneRecord({
        objectId,
        objectTypeId,
        secrets,
        crToken,
        allowEmployeeCreate,
        putOnlyMode,
      });

      processed.push(result);

      if (
        result.operation === "success" ||
        result.operation === "create" ||
        result.operation === "update"
      ) {
        successCount += 1;
      } else if (result.operation === "noop") {
        noopCount += 1;
      } else if (result.operation === "blocked") {
        blockedCount += 1;
      }
    } catch (error) {
      errorCount += 1;

      const safeMessage = truncateSafeErrorMessage(error);
      const meta = toErrorMeta(error);

      errors.push({
        objectId: String(objectId),
        errorMessage: safeMessage,
        httpStatus: meta.httpStatus,
        errorCode: meta.errorCode,
      });

      processed.push({
        objectId: String(objectId),
        operation: "error",
      });

      logError("rtbt workflow record failed", {
        objectId: String(objectId),
        ...meta,
      });

      try {
        await writebackHubspot({
          hubspotToken: secrets.HUBSPOT_PRIVATE_APP_TOKEN,
          objectTypeId,
          objectId,
          properties: {
            last_sync_status: "error",
            last_sync_error: safeMessage,
            last_sync_at: new Date().toISOString(),
          },
        });
      } catch (writebackErr) {
        logError("rtbt error writeback failed", {
          objectId: String(objectId),
          ...toErrorMeta(writebackErr),
        });
      }

      try {
        await putFailState("rtbt", objectId, {
          status: "error",
          message: safeMessage,
          extra: {
            httpStatus: meta.httpStatus,
            errorCode: meta.errorCode,
            responseDataSnippet: meta.responseDataSnippet || null,
          },
        });
      } catch (failStateErr) {
        logError("rtbt fail-state write failed", {
          objectId: String(objectId),
          ...toErrorMeta(failStateErr),
        });
      }
    }
  }

  logInfo("rtbt workflow complete", {
    processedCount: processed.length,
    successCount,
    noopCount,
    blockedCount,
    errorCount,
  });

  return {
    skipped: false,
    processedCount: processed.length,
    successCount,
    noopCount,
    blockedCount,
    errorCount,
    processed,
    errors,
  };
}

export default runRtRbtWorkflow;