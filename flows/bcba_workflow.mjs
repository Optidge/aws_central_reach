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
  process.env.HS_BCBA_OBJECT_TYPE_ID || "2-55656302";

const HUBSPOT_PORTAL_ID_TEST =
  process.env.HUBSPOT_PORTAL_ID_TEST || "50850427";

const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || "30000");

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
  "bcba_name",
  "date_of_birth",
  "email",
  "work_email",
  "address",
  "home_apt",
  "city_work",
  "home_state",
  "employee_phone",
  "medicaid_id__ny",
  "medicaid_id__nj",
  "medicaid_id__co",
  "credentialed_insurances__ny",
  "central_reach_record_link",
];

const BCBA_METADATA_FIELD_IDS = {
  email: 138069,
  medicaid_id__ny: 126216,
  medicaid_id__nj: 138112,
  medicaid_id__co: 138113,
  credentialed_with_medicaid_ny: 134444,
  hubspot_link_to_bcba_record: 138703,
};

const CR_EMPLOYEE_LABELS = {
  ALL_EMPLOYEES: 1052618,
  BCBA: 1052629,
  CLINICAL: 1052643,
  NY_EMPLOYEE: 1107685,
  CO_EMPLOYEE: 1107687,
};

const MANAGED_BCBA_LABEL_IDS = new Set([
  CR_EMPLOYEE_LABELS.BCBA,
  CR_EMPLOYEE_LABELS.NY_EMPLOYEE,
  CR_EMPLOYEE_LABELS.CO_EMPLOYEE,
  CR_EMPLOYEE_LABELS.CLINICAL,
]);

const BLOCKED_CREATE_MESSAGE =
  "PUT_ONLY_MODE enabled: create disabled until sandbox. Provide an existing employee_id or disable PUT_ONLY_MODE + enable ALLOW_EMPLOYEE_CREATE.";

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

function hubspotMissingProperty(error, propertyName) {
  const data = error?.responseData;
  const errors = Array.isArray(data?.errors) ? data.errors : [];

  const fromErrors = errors.some(
    (e) =>
      e?.code === "PROPERTY_DOESNT_EXIST" &&
      Array.isArray(e?.context?.propertyName) &&
      e.context.propertyName.includes(propertyName)
  );

  if (fromErrors) return true;

  const text = String(data?.message || "");
  return text.includes(`Property "${propertyName}" does not exist`);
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
  const s = String(value ?? "").trim();
  if (!s) return null;

  if (/^[A-Za-z]{2}$/.test(s)) return s.toUpperCase();

  const normalizedName = s.replace(/\./g, "").replace(/\s+/g, " ").toUpperCase();
  return US_STATE_NAME_TO_CODE[normalizedName] || null;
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

function splitFullName(value) {
  const full = String(value ?? "").trim();
  if (!full) return { firstName: null, lastName: null };

  const parts = full.split(/\s+/).filter(Boolean);
  if (!parts.length) return { firstName: null, lastName: null };

  return {
    firstName: parts[0] || null,
    lastName: parts.length > 1 ? parts.slice(1).join(" ") : null,
  };
}

function buildEmployeePayload({ objectId, properties }) {
  const { firstName, lastName } = splitFullName(properties?.bcba_name);

  return {
    externalSystemId: String(properties?.hs_object_id || objectId),
    firstName,
    lastName,
    dateOfBirth: normalizeDateOfBirth(properties?.date_of_birth),
    primaryEmail: cleanEmail(properties?.work_email),
    addressLine1: trimOrNull(properties?.address),
    addressLine2: trimOrNull(properties?.home_apt),
    city: trimOrNull(properties?.city_work),
    stateProvince: normalizeStateProvince(properties?.home_state),
    phoneCell: normalizePhone(properties?.employee_phone),
  };
}

function buildBcbaMetadataPayload(properties) {
  return {
    email: cleanEmail(properties?.email),
    medicaid_id__ny: trimOrNull(properties?.medicaid_id__ny),
    medicaid_id__nj: trimOrNull(properties?.medicaid_id__nj),
    medicaid_id__co: trimOrNull(properties?.medicaid_id__co),
    credentialed_with_medicaid_ny: trimOrNull(
      properties?.credentialed_insurances__ny
    ),
  };
}

function requiredBcbaLabelIds({ stateCode }) {
  const labels = [
    CR_EMPLOYEE_LABELS.ALL_EMPLOYEES,
    CR_EMPLOYEE_LABELS.BCBA,
    CR_EMPLOYEE_LABELS.CLINICAL,
  ];

  if (stateCode === "NY") labels.push(CR_EMPLOYEE_LABELS.NY_EMPLOYEE);
  if (stateCode === "CO") labels.push(CR_EMPLOYEE_LABELS.CO_EMPLOYEE);

  return labels;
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
  if (!integrationLastWrite) {
    return { eligible: true, reason: "missing_integration_last_write" };
  }

  const hsLast = new Date(properties?.hs_lastmodifieddate).getTime();
  if (!Number.isFinite(hsLast)) {
    return { eligible: false, reason: "invalid_hs_lastmodifieddate" };
  }

  const lastWrite = new Date(integrationLastWrite).getTime();
  if (!Number.isFinite(lastWrite)) {
    return { eligible: false, reason: "invalid_integration_last_write" };
  }

  return {
    eligible: hsLast > lastWrite,
    reason: hsLast > lastWrite ? "stale_integration" : "already_integrated",
  };
}

function truncateSafeErrorMessage(error) {
  const msg = toErrorMeta(error)?.errorMessage || "unknown_error";
  return String(msg).slice(0, 500);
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

function buildHubspotBcbaUrl(hsObjectId, objectTypeId) {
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

function logCrOutboundRequest({
  operation,
  objectId,
  method,
  url,
  payload,
  contactId = null,
  fieldId = null,
}) {
  logInfo("BCBA workflow CR outbound request", {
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
  try {
    return await updateObjectProperties(hubspotToken, objectTypeId, objectId, properties);
  } catch (error) {
    if (
      Object.prototype.hasOwnProperty.call(properties, "employee_id") &&
      hubspotMissingProperty(error, "employee_id")
    ) {
      const fallbackProperties = { ...properties };
      delete fallbackProperties.employee_id;

      logInfo("bcba_writeback_employee_id_missing_on_object", {
        objectId: String(objectId),
        objectTypeId: String(objectTypeId),
        removedProperty: "employee_id",
      });

      return updateObjectProperties(
        hubspotToken,
        objectTypeId,
        objectId,
        fallbackProperties
      );
    }

    throw error;
  }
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
      const err = new Error("missing_contact_id_from_byExternalSystemId_response");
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
    ContactForm: "Admin",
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

async function putMetadataField({
  contactId,
  fieldId,
  value,
  crToken,
  crApiKey,
  objectId,
}) {
  if (value == null || String(value).trim() === "") return;

  logCrOutboundRequest({
    operation: "cr.metadata.updateField",
    objectId,
    contactId,
    fieldId,
    method: "PUT",
    url: `${CR_BASE_URL}/contacts/${contactId}/metadata/${fieldId}`,
    payload: { inputValue: String(value).trim() },
  });

  await putContactMetadataField({
    contactId,
    fieldId,
    value,
    crToken,
    crApiKey,
    fieldType: "Input",
    logContext: {
      workflow: "bcba",
      objectId: String(objectId),
    },
  });
}

async function putBcbaMetadataFields({
  contactId,
  metadataValues,
  crToken,
  crApiKey,
  objectId,
}) {
  await putMetadataField({
    contactId,
    fieldId: BCBA_METADATA_FIELD_IDS.email,
    value: metadataValues.email,
    crToken,
    crApiKey,
    objectId,
  });

  await putMetadataField({
    contactId,
    fieldId: BCBA_METADATA_FIELD_IDS.medicaid_id__ny,
    value: metadataValues.medicaid_id__ny,
    crToken,
    crApiKey,
    objectId,
  });

  await putMetadataField({
    contactId,
    fieldId: BCBA_METADATA_FIELD_IDS.medicaid_id__nj,
    value: metadataValues.medicaid_id__nj,
    crToken,
    crApiKey,
    objectId,
  });

  await putMetadataField({
    contactId,
    fieldId: BCBA_METADATA_FIELD_IDS.medicaid_id__co,
    value: metadataValues.medicaid_id__co,
    crToken,
    crApiKey,
    objectId,
  });

  await putMetadataField({
    contactId,
    fieldId: BCBA_METADATA_FIELD_IDS.credentialed_with_medicaid_ny,
    value: metadataValues.credentialed_with_medicaid_ny,
    crToken,
    crApiKey,
    objectId,
  });

  await putMetadataField({
    contactId,
    fieldId: BCBA_METADATA_FIELD_IDS.hubspot_link_to_bcba_record,
    value: metadataValues.hubspot_link_to_bcba_record,
    crToken,
    crApiKey,
    objectId,
  });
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

    logInfo("bcba_labels_body_fallback", {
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

async function syncBcbaEmployeeLabels({
  crToken,
  crApiKey,
  contactId,
  stateCode,
  objectId,
}) {
  const requiredLabelIds = requiredBcbaLabelIds({ stateCode });

  const existingLabelIds = await getContactLabelIds({
    crToken,
    crApiKey,
    contactId,
    objectId,
  });

  const existingUnmanaged = existingLabelIds.filter(
    (id) => !MANAGED_BCBA_LABEL_IDS.has(Number(id))
  );

  const desiredLabelIds = mergeUniqueNumericIds([
    ...existingUnmanaged,
    ...requiredLabelIds,
  ]);

  if (sameNumericIdSet(existingLabelIds, desiredLabelIds)) {
    return {
      operation: "noop",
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

  const stateCodeForLabels = normalizeStateForEmployeeLabels(props?.home_state);
  const hubspotBcbaRecordUrl = buildHubspotBcbaUrl(
    props?.hs_object_id || objectId,
    objectTypeId
  );

  const employeePayload = buildEmployeePayload({
    objectId,
    properties: props,
  });

  const metadataValues = {
    ...buildBcbaMetadataPayload(props),
    hubspot_link_to_bcba_record: hubspotBcbaRecordUrl,
  };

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

    logInfo("bcba_contactid_identifier_preserve", {
      objectId: String(objectId),
      contactId: String(contactId),
      preservedExternalSystemId: safePayload.preservedExternalSystemId,
      preservedPrimaryEmail: safePayload.preservedPrimaryEmail,
    });
  }

  const desiredHash = hashPayload({
    employee: contactIdPayload || employeePayload,
    metadata: metadataValues,
  });

  const previousHash = String(props?.last_sync_hash || "");

  const baseProcessed = {
    objectId: String(objectId),
    externalSystemId: employeePayload.externalSystemId,
  };

  const freshnessGate = isFreshEnough(props);

  if (!freshnessGate.eligible) {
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

        return {
          ...baseProcessed,
          operation: "blocked",
        };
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

        return {
          ...baseProcessed,
          operation: "blocked",
        };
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

  let labelSyncResult = null;

  if (contactId) {
    labelSyncResult = await withRetry(
      () =>
        syncBcbaEmployeeLabels({
          crToken,
          crApiKey: secrets.CR_API_KEY,
          contactId,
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

    await putBcbaMetadataFields({
      contactId,
      metadataValues,
      crToken,
      crApiKey: secrets.CR_API_KEY,
      objectId,
    });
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
    successProps.central_reach_record_link =
      buildCentralReachContactUrl(contactId);
  }

  await writebackHubspot({
    hubspotToken: secrets.HUBSPOT_PRIVATE_APP_TOKEN,
    objectTypeId,
    objectId,
    properties: successProps,
  });

  await putSuccessState("bcba", objectId, {
    status: "success",
    extra: {
      operation,
      employeeId: contactId ? String(contactId) : null,
      payloadHash: desiredHash,
      labelOperation: labelSyncResult?.operation || null,
    },
  });

  await clearFailState("bcba", objectId);

  return {
    ...baseProcessed,
    operation,
    ...(contactId ? { employee_id: String(contactId) } : {}),
    labelSyncResult,
  };
}

export async function runBcbaWorkflow({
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

  logInfo("bcba workflow starting", {
    totalQueued: normalizedIds.length,
    hubspotObjectTypeId: objectTypeId,
    allowEmployeeCreate,
    putOnlyMode,
  });

  const crToken = await getCrToken(secrets, {
    logContext: { workflow: "bcba" },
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

      logError("bcba workflow record failed", {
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
        logError("bcba error writeback failed", {
          objectId: String(objectId),
          ...toErrorMeta(writebackErr),
        });
      }

      try {
        await putFailState("bcba", objectId, {
          status: "error",
          message: safeMessage,
          extra: {
            httpStatus: meta.httpStatus,
            errorCode: meta.errorCode,
            responseDataSnippet: meta.responseDataSnippet || null,
          },
        });
      } catch (failStateErr) {
        logError("bcba fail-state write failed", {
          objectId: String(objectId),
          ...toErrorMeta(failStateErr),
        });
      }
    }
  }

  logInfo("bcba workflow complete", {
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

export default runBcbaWorkflow;