import crypto from "node:crypto";
import {
  getDealById,
  updateDealProperties,
} from "../lib/hubspot.mjs";
import {
  getCrTokenCache,
  setCrTokenCache,
  putSuccessState,
  putFailState,
  clearFailState,
} from "../lib/dynamo.mjs";

const CR_BASE_URL =
  process.env.CR_BASE_URL || "https://partners-api.centralreach.com/enterprise/v1";

const CR_TOKEN_URL =
  process.env.CR_TOKEN_URL || "https://login.centralreach.com/connect/token";

const CR_CLIENT_CONTACT_FORM =
  process.env.CR_CLIENT_CONTACT_FORM || "Public Client Intake Form";

const CR_CLIENT_ID_PROPERTY =
  process.env.HUBSPOT_CR_CONTACT_ID_PROPERTY || "client_id_number";

const HUBSPOT_PORTAL_ID_TEST =
  process.env.HUBSPOT_PORTAL_ID_TEST || "50850427";

const HUBSPOT_DEAL_OBJECT_TYPE_ID =
  process.env.HUBSPOT_DEAL_OBJECT_TYPE_ID || "0-3";

const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || "30000");

const CR_CLIENT_LABELS = {
  ALL_CLIENTS: 1052619,
  NY_CLIENT: 1082499,
  CO_CLIENT: 1082500,
};

const CR_META_FIELDS = {
  ALLERGIES: 126214,
  MALADAPTIVE_BEHAVIORS: 126207,
  COMORBID_DIAGNOSIS: 132303,
  BT_1_NAME: 131313,
  BT_2_NAME: 138092,
  WORK_SCHEDULE_1: 132304,
  WORK_SCHEDULE_2: 138093,
  CLIENT_AVAILABILITY: 126209,
  TOTAL_ASSIGNED_HOURS: 134331,
  APPROVED_AUTH_HOURS: 132431,
  AUTH_PERIOD: 134672,
  PHYSICIAN_CREDENTIALS: 131151,
  ASD_DIAGNOSIS_DATE: 131195,
  ASD_DIAGNOSIS_DATE_SECONDARY: 138701,
  SUPERVISING_BCBA: 131308,
  INITIAL_ASSESSMENT_BCBA: 131314,
  SEVERITY_LEVEL: 133826,
  POLICY_HOLDER_NAME: 138090,
  POLICY_HOLDER_DOB: 137667,
  CURRENT_INSURANCE: 126210,
  INSURANCE_ID: 131316,
  HUBSPOT_LINK_TO_CASE_RECORD: 138702,
};

const CR_METADATA_FIELD_TYPES = Object.values(CR_META_FIELDS).reduce(
  (acc, fieldId) => {
    acc[fieldId] = "Input";
    return acc;
  },
  {}
);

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

function sanitizeCrResponseForLog(data) {
  return redactPotentialPhi(safeString(data, 1200));
}

function toErrorMeta(error) {
  return {
    errorName: error?.name || "Error",
    errorMessage: redactPotentialPhi(safeString(error?.message, 900)),
    errorStack: safeString(error?.stack, 1200),
    httpStatus: error?.httpStatus || error?.status || null,
    responseDataSnippet: sanitizeCrResponseForLog(error?.responseData),
  };
}

function sanitizePayloadForLog(payload) {
  const clone = { ...(payload || {}) };

  if (clone.FirstName) clone.FirstName = "[REDACTED]";
  if (clone.LastName) clone.LastName = "[REDACTED]";
  if (clone.GuardianFirstName) clone.GuardianFirstName = "[REDACTED]";
  if (clone.GuardianLastName) clone.GuardianLastName = "[REDACTED]";
  if (clone.PrimaryEmail) clone.PrimaryEmail = "[REDACTED_EMAIL]";
  if (clone.PhoneCell) clone.PhoneCell = "[REDACTED_PHONE]";
  if (clone.AddressLine1) clone.AddressLine1 = "[REDACTED]";
  if (clone.AddressLine2) clone.AddressLine2 = "[REDACTED]";
  if (clone.City) clone.City = "[REDACTED]";
  if (clone.ZipPostalCode) clone.ZipPostalCode = "[REDACTED]";

  return clone;
}

function cleanEmail(value) {
  const normalized = String(value || "").trim().toLowerCase();
  return normalized || null;
}

function isValidEmail(value) {
  if (!value) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function normalizePhone(value) {
  const digits = String(value || "").replace(/\D+/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return digits.slice(1);
  if (digits.length === 10) return digits;
  return null;
}

function mapGender(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (normalized === "male") return "Male";
  if (normalized === "female") return "Female";
  return null;
}

function toIsoMidnight(value) {
  if (!value) return null;

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");

  return `${yyyy}-${mm}-${dd}T00:00:00.000Z`;
}

function hsDateToIsoOrNull(value) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return null;
  }

  const n = Number(value);
  if (Number.isFinite(n) && n > 0) {
    const d = new Date(n);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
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

  const normalizedName = s
    .replace(/\./g, "")
    .replace(/\s+/g, " ")
    .toUpperCase();

  return US_STATE_NAME_TO_CODE[normalizedName] || null;
}

function normalizeClientStateForLabel(stateValue) {
  const normalized = String(stateValue || "").trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "ny" || normalized === "new york") return "NY";
  if (normalized === "co" || normalized === "colorado") return "CO";
  return null;
}

function requiredClientLabelIdsForState(stateValue) {
  const normalizedState = normalizeClientStateForLabel(stateValue);
  const labelIds = [CR_CLIENT_LABELS.ALL_CLIENTS];

  if (normalizedState === "NY") labelIds.push(CR_CLIENT_LABELS.NY_CLIENT);
  if (normalizedState === "CO") labelIds.push(CR_CLIENT_LABELS.CO_CLIENT);

  return labelIds;
}

function buildHubspotDealUrl(hsObjectId) {
  const id = String(hsObjectId || "").trim();
  if (!id) return null;

  return `https://app.hubspot.com/contacts/${HUBSPOT_PORTAL_ID_TEST}/record/${HUBSPOT_DEAL_OBJECT_TYPE_ID}/${id}`;
}

function buildCentralReachContactUrl(contactId) {
  const id = String(contactId || "").trim();
  if (!id) return null;
  return `https://members.centralreach.com/#contacts/details/?id=${id}`;
}

function stableSortObject(value) {
  if (Array.isArray(value)) {
    return value.map(stableSortObject);
  }

  if (value && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = stableSortObject(value[key]);
    }
    return sorted;
  }

  return value;
}

function hashPayload(payload) {
  const normalized = stableSortObject(payload);
  const raw = JSON.stringify(normalized);
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function buildCrHeaders({ token, apiKey }) {
  return {
    Authorization: `Bearer ${token}`,
    "x-api-key": apiKey,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
}

async function parseJsonResponse(response) {
  const text = await response.text();

  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text };
  }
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

async function crRequest(path, options = {}) {
  const result = await crRequestDetailed(path, options);
  return result.data;
}

async function fetchCrToken({ clientId, clientSecret }) {
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
  });

  const response = await fetch(CR_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const data = await parseJsonResponse(response);

  if (!response.ok) {
    const error = new Error(
      `CentralReach token request failed: ${response.status} ${response.statusText}`
    );
    error.httpStatus = response.status;
    error.status = response.status;
    error.responseData = data;
    throw error;
  }

  if (!data?.access_token) {
    throw new Error("CentralReach token request failed: access_token missing");
  }

  return {
    accessToken: data.access_token,
    expiresIn: Number(data.expires_in || 3600),
  };
}

async function getOrCreateCrToken(secrets) {
  const cached = await getCrTokenCache({ minValidityMs: 60000 });

  if (cached?.token) {
    return cached.token;
  }

  const fresh = await fetchCrToken({
    clientId: secrets.CR_CLIENT_ID,
    clientSecret: secrets.CR_CLIENT_SECRET,
  });

  await setCrTokenCache(fresh.accessToken, {
    expiresInSeconds: fresh.expiresIn,
  });

  return fresh.accessToken;
}

function transformDealToCrPayload(deal) {
  const props = deal?.properties || {};
  const email = cleanEmail(props.email);

  return {
    ContactForm: CR_CLIENT_CONTACT_FORM,
    ExternalSystemId: String(deal.id || props.hs_object_id || ""),
    FirstName: props.phi_first_name__cloned_ || null,
    LastName: props.phi_last_name || null,
    DateOfBirth: toIsoMidnight(props.phi_date_of_birth),
    Gender: mapGender(props.phi_gender),
    PrimaryEmail: isValidEmail(email) ? email : null,
    PhoneCell: normalizePhone(props.phone),
    AddressLine1:
      props.if_services_will_be_in_more_than_one_location__list_the_other_addres ||
      props.street_address ||
      null,
    AddressLine2: props.home_apt || null,
    City: props.location_city || null,
    StateProvince: normalizeStateProvince(
      props.location_central_reach || props.location
    ),
    ZipPostalCode: props.postal_code || null,
    GuardianFirstName: props.guardian_first_name || null,
    GuardianLastName: props.guardian_last_name || null,
  };
}

function validateCreatePayload(payload, dealId) {
  const missing = [];

  if (!payload.FirstName) missing.push("FirstName");
  if (!payload.LastName) missing.push("LastName");

  if (missing.length) {
    throw new Error(
      `PayloadValidationError: deal ${dealId} missing required fields: ${missing.join(", ")}`
    );
  }
}

function extractCrContactId(responseData) {
  return (
    String(
      responseData?.contact?.contactId ||
        responseData?.contactId ||
        responseData?.id ||
        ""
    ).trim() || null
  );
}

async function fetchDealForWorkflow(hubspotToken, dealId) {
  const properties = [
    "hs_object_id",
    "hs_lastmodifieddate",
    "integration_last_write",
    "updated_by_integration",
    "last_sync_hash",
    "last_sync_at",
    "last_sync_status",
    "last_sync_error",
    CR_CLIENT_ID_PROPERTY,

    "phi_first_name__cloned_",
    "phi_last_name",
    "phi_date_of_birth",
    "phi_gender",
    "email",
    "phone",
    "if_services_will_be_in_more_than_one_location__list_the_other_addres",
    "street_address",
    "home_apt",
    "location_city",
    "location_central_reach",
    "location",
    "postal_code",
    "guardian_first_name",
    "guardian_last_name",

    "allergies",
    "maladaptive_behaviors__clinical",
    "comorbid_diagnosis__clinical",
    "current_primary_bt",
    "current_primary_bt_2",
    "bt_work_schedule_confirmed",
    "bt_work_schedule_2_confirmed",
    "client_availability_completed",
    "assigned_hours",
    "authorized_hours",
    "auth_start_date",
    "auth_end_date",
    "physician_name",
    "npi_number",
    "physician_name__commercial",
    "npi_number__commercial",
    "most_recent_asd_diagnosis_date_medicaid",
    "most_recent_asd_diagnosis_date_1",
    "most_recent_asd_diagnosis_date_2",
    "supervising_bcba",
    "initial_assessment_bcba",
    "policy_holder_name",
    "phi__policy_holder_dob",
    "severity_level_clinical",
    "n1_what_type_of_insurance",
    "n2_what_type_of_insurance",
    "n3_what_type_of_insurance",
    "n4_what_type_of_insurance",
    "insurance_primary",
    "insurance_1__other__summary",
    "insurance_id_1",
    "insurance_id_2",
    "insurance_id_3",
    "insurance_id_4",
    "central_reach_link_to_client",
  ];

  return getDealById(hubspotToken, dealId, properties);
}

async function writeSuccessOrNoopWriteback({
  hubspotToken,
  dealId,
  crContactId,
  payloadHash,
  status,
}) {
  const properties = {
    updated_by_integration: true,
    integration_last_write: new Date().toISOString(),
    last_sync_at: new Date().toISOString(),
    last_sync_status: status,
    last_sync_error: "",
    last_sync_hash: payloadHash,
  };

  if (crContactId) {
    properties[CR_CLIENT_ID_PROPERTY] = String(crContactId);
    properties.central_reach_link_to_client =
      buildCentralReachContactUrl(crContactId);
  }

  return updateDealProperties(hubspotToken, dealId, properties);
}

async function writeErrorWriteback({ hubspotToken, dealId, errorMessage }) {
  const properties = {
    last_sync_at: new Date().toISOString(),
    last_sync_status: "error",
    last_sync_error: String(errorMessage || "").slice(0, 500),
  };

  return updateDealProperties(hubspotToken, dealId, properties);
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

async function getContactLabelIds({ contactId, crToken, crApiKey }) {
  const result = await crRequestDetailed(`/contacts/${contactId}/labels`, {
    method: "GET",
    token: crToken,
    apiKey: crApiKey,
  });

  return extractLabelIdsFromResponse(result.data);
}

async function postContactLabels({ contactId, labelIds, crToken, crApiKey }) {
  const normalizedLabelIds = mergeUniqueNumericIds(labelIds);
  if (!normalizedLabelIds.length) {
    return { operation: "skip_empty" };
  }

  try {
    await crRequestDetailed(`/contacts/${contactId}/labels`, {
      method: "POST",
      token: crToken,
      apiKey: crApiKey,
      body: { labels: normalizedLabelIds.map((labelId) => ({ labelId })) },
    });

    return { operation: "updated", bodyShape: "labels[]" };
  } catch (error) {
    if (error?.httpStatus !== 400) throw error;

    await crRequestDetailed(`/contacts/${contactId}/labels`, {
      method: "POST",
      token: crToken,
      apiKey: crApiKey,
      body: { labelIds: normalizedLabelIds },
    });

    return { operation: "updated", bodyShape: "labelIds[]" };
  }
}

async function syncClientLabels({
  contactId,
  stateValue,
  crToken,
  crApiKey,
}) {
  const requiredIds = requiredClientLabelIdsForState(stateValue);
  const existingIds = await getContactLabelIds({
    contactId,
    crToken,
    crApiKey,
  });

  const mergedIds = mergeUniqueNumericIds([...existingIds, ...requiredIds]);
  const missingRequiredCount = requiredIds.filter(
    (id) => !existingIds.includes(id)
  ).length;

  if (missingRequiredCount === 0) {
    return {
      operation: "noop",
      existingCount: existingIds.length,
      mergedCount: mergedIds.length,
      normalizedState: normalizeClientStateForLabel(stateValue),
      requiredLabelIds: requiredIds,
    };
  }

  const postResult = await postContactLabels({
    contactId,
    labelIds: mergedIds,
    crToken,
    crApiKey,
  });

  return {
    operation: postResult.operation,
    bodyShape: postResult.bodyShape || null,
    existingCount: existingIds.length,
    mergedCount: mergedIds.length,
    normalizedState: normalizeClientStateForLabel(stateValue),
    requiredLabelIds: requiredIds,
  };
}

function toTrimmedOrNull(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  return s || null;
}

function joinMetadataParts(parts) {
  const clean = parts.map((p) => toTrimmedOrNull(p)).filter(Boolean);
  return clean.length ? clean.join(", ") : null;
}

function getCurrentInsuranceMetaValue(dealProps) {
  const primary = dealProps.insurance_primary
    ? String(dealProps.insurance_primary).trim()
    : null;
  const otherSummary = dealProps.insurance_1__other__summary
    ? String(dealProps.insurance_1__other__summary).trim()
    : null;

  if (primary && primary.toLowerCase() === "other") {
    return otherSummary || "Other";
  }

  return primary || otherSummary || null;
}

function getInsuranceIdForMetaField(dealProps, slotIndex) {
  const slotField = `insurance_id_${slotIndex}`;
  const value = dealProps[slotField];
  if (value == null) return null;

  const s = String(value).trim();
  return s || null;
}

function toMetadataDate(value) {
  const iso = hsDateToIsoOrNull(value);
  if (!iso) return null;

  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;

  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const yyyy = String(d.getUTCFullYear());

  return `${mm}/${dd}/${yyyy}`;
}

function getPhysicianCredentialsByInsuranceType(dealProps) {
  const insuranceType = toTrimmedOrNull(
    dealProps.n1_what_type_of_insurance
  )?.toLowerCase();

  if (insuranceType === "medicaid ffs") {
    return joinMetadataParts([dealProps.physician_name, dealProps.npi_number]);
  }

  if (
    insuranceType === "commercial enrolled" ||
    insuranceType === "commercial oon"
  ) {
    return joinMetadataParts([
      dealProps.physician_name__commercial,
      dealProps.npi_number__commercial,
    ]);
  }

  return null;
}

function getAsdDiagnosisDateByInsuranceType(dealProps) {
  const insuranceType = toTrimmedOrNull(
    dealProps.n1_what_type_of_insurance
  )?.toLowerCase();

  if (insuranceType === "medicaid ffs") {
    return toMetadataDate(dealProps.most_recent_asd_diagnosis_date_medicaid);
  }

  if (
    insuranceType === "commercial enrolled" ||
    insuranceType === "commercial oon"
  ) {
    return toMetadataDate(dealProps.most_recent_asd_diagnosis_date_1);
  }

  return null;
}

function getSecondaryAsdDiagnosisDateByInsuranceType(dealProps) {
  const insuranceType = toTrimmedOrNull(
    dealProps.n2_what_type_of_insurance
  )?.toLowerCase();

  if (insuranceType === "medicaid ffs") {
    return toMetadataDate(dealProps.most_recent_asd_diagnosis_date_medicaid);
  }

  if (
    insuranceType === "commercial enrolled" ||
    insuranceType === "commercial oon"
  ) {
    return toMetadataDate(dealProps.most_recent_asd_diagnosis_date_2);
  }

  return null;
}

function getAuthPeriodValue(dealProps) {
  const start = toMetadataDate(dealProps.auth_start_date);
  const end = toMetadataDate(dealProps.auth_end_date);

  if (start && end) return `${start} - ${end}`;
  return start || end || null;
}

function getExtendedMetadataValues(dealProps) {
  return {
    [CR_META_FIELDS.ALLERGIES]: toTrimmedOrNull(dealProps.allergies),
    [CR_META_FIELDS.MALADAPTIVE_BEHAVIORS]: toTrimmedOrNull(
      dealProps.maladaptive_behaviors__clinical
    ),
    [CR_META_FIELDS.COMORBID_DIAGNOSIS]: toTrimmedOrNull(
      dealProps.comorbid_diagnosis__clinical
    ),
    [CR_META_FIELDS.BT_1_NAME]: toTrimmedOrNull(dealProps.current_primary_bt),
    [CR_META_FIELDS.BT_2_NAME]: toTrimmedOrNull(
      dealProps.current_primary_bt_2
    ),
    [CR_META_FIELDS.WORK_SCHEDULE_1]: toTrimmedOrNull(
      dealProps.bt_work_schedule_confirmed
    ),
    [CR_META_FIELDS.WORK_SCHEDULE_2]: toTrimmedOrNull(
      dealProps.bt_work_schedule_2_confirmed
    ),
    [CR_META_FIELDS.CLIENT_AVAILABILITY]: toTrimmedOrNull(
      dealProps.client_availability_completed
    ),
    [CR_META_FIELDS.TOTAL_ASSIGNED_HOURS]: toTrimmedOrNull(
      dealProps.assigned_hours
    ),
    [CR_META_FIELDS.APPROVED_AUTH_HOURS]: toTrimmedOrNull(
      dealProps.authorized_hours
    ),
    [CR_META_FIELDS.AUTH_PERIOD]: getAuthPeriodValue(dealProps),
    [CR_META_FIELDS.PHYSICIAN_CREDENTIALS]:
      getPhysicianCredentialsByInsuranceType(dealProps),
    [CR_META_FIELDS.ASD_DIAGNOSIS_DATE]:
      getAsdDiagnosisDateByInsuranceType(dealProps),
    [CR_META_FIELDS.ASD_DIAGNOSIS_DATE_SECONDARY]:
      getSecondaryAsdDiagnosisDateByInsuranceType(dealProps),
    [CR_META_FIELDS.SUPERVISING_BCBA]: toTrimmedOrNull(
      dealProps.supervising_bcba
    ),
    [CR_META_FIELDS.INITIAL_ASSESSMENT_BCBA]: toTrimmedOrNull(
      dealProps.initial_assessment_bcba
    ),
    [CR_META_FIELDS.SEVERITY_LEVEL]: toTrimmedOrNull(
      dealProps.severity_level_clinical
    ),
    [CR_META_FIELDS.POLICY_HOLDER_NAME]: toTrimmedOrNull(
      dealProps.policy_holder_name
    ),
    [CR_META_FIELDS.POLICY_HOLDER_DOB]: toMetadataDate(
      dealProps.phi__policy_holder_dob
    ),
    [CR_META_FIELDS.CURRENT_INSURANCE]:
      getCurrentInsuranceMetaValue(dealProps),
    [CR_META_FIELDS.INSURANCE_ID]: getInsuranceIdForMetaField(dealProps, 1),
    [CR_META_FIELDS.HUBSPOT_LINK_TO_CASE_RECORD]: buildHubspotDealUrl(
      dealProps.hs_object_id
    ),
  };
}

function getMetadataPutBody(fieldId, value) {
  const normalizedFieldId = Number(fieldId);
  const normalizedValue = String(value).trim();
  const fieldType = CR_METADATA_FIELD_TYPES[normalizedFieldId] || "Input";

  if (fieldType === "TextArea") {
    return { textAreaValue: normalizedValue };
  }

  return { inputValue: normalizedValue };
}

function getMetadataValuePreview(metadataField) {
  const md = metadataField?.metadataDefinitionAndValue || {};
  const value =
    md?.inputValue ??
    md?.textAreaValue ??
    md?.singleSelect ??
    md?.legacyValue ??
    metadataField?.value ??
    null;

  return value == null ? null : String(value).slice(0, 60);
}

async function updateContactMetadataField({
  contactId,
  fieldId,
  value,
  crToken,
  crApiKey,
}) {
  const normalizedFieldId = Number(fieldId);

  if (value === undefined || value === null || String(value).trim() === "") {
    logInfo("META_PUT_SKIP_EMPTY", {
      contactId: String(contactId),
      fieldId: normalizedFieldId,
    });

    return { fieldId: normalizedFieldId, operation: "skip_empty" };
  }

  const body = getMetadataPutBody(normalizedFieldId, value);

  try {
    const response = await crRequestDetailed(
      `/contacts/${contactId}/metadata/${normalizedFieldId}`,
      {
        method: "PUT",
        token: crToken,
        apiKey: crApiKey,
        body,
      }
    );

    return {
      fieldId: normalizedFieldId,
      operation: "updated",
      routeUsed: "/contacts/{ContactId}/metadata/{FieldId}",
      httpStatus: response.status,
    };
  } catch (error) {
    if (error?.httpStatus !== 404) throw error;

    const response = await crRequestDetailed(
      `/contacts/client/${contactId}/metadata/${normalizedFieldId}`,
      {
        method: "PUT",
        token: crToken,
        apiKey: crApiKey,
        body,
      }
    );

    return {
      fieldId: normalizedFieldId,
      operation: "updated",
      routeUsed: "/contacts/client/{ContactId}/metadata/{FieldId}",
      httpStatus: response.status,
    };
  }
}

async function verifyContactMetadataField({
  contactId,
  fieldId,
  crToken,
  crApiKey,
}) {
  const normalizedFieldId = Number(fieldId);

  try {
    const response = await crRequestDetailed(`/contacts/${contactId}/metadata`, {
      method: "GET",
      token: crToken,
      apiKey: crApiKey,
    });

    const metadataFields = Array.isArray(response?.data?.metadataFields)
      ? response.data.metadataFields
      : [];

    const match =
      metadataFields.find((f) => Number(f?.fieldId) === normalizedFieldId) ||
      null;

    return {
      fieldId: normalizedFieldId,
      verified: Boolean(match),
      valuePreview: getMetadataValuePreview(match),
      routeUsed: "/contacts/{ContactId}/metadata",
    };
  } catch (error) {
    if (error?.httpStatus !== 404) {
      return {
        fieldId: normalizedFieldId,
        verified: false,
        verifyError: toErrorMeta(error).errorMessage,
      };
    }

    try {
      const response = await crRequestDetailed(
        `/contacts/client/${contactId}/metadata`,
        {
          method: "GET",
          token: crToken,
          apiKey: crApiKey,
        }
      );

      const metadataFields = Array.isArray(response?.data?.metadataFields)
        ? response.data.metadataFields
        : [];

      const match =
        metadataFields.find((f) => Number(f?.fieldId) === normalizedFieldId) ||
        null;

      return {
        fieldId: normalizedFieldId,
        verified: Boolean(match),
        valuePreview: getMetadataValuePreview(match),
        routeUsed: "/contacts/client/{ContactId}/metadata",
      };
    } catch (fallbackError) {
      return {
        fieldId: normalizedFieldId,
        verified: false,
        verifyError: toErrorMeta(fallbackError).errorMessage,
      };
    }
  }
}

async function syncClientMetadata({
  contactId,
  dealProps,
  crToken,
  crApiKey,
}) {
  const metadataValues = getExtendedMetadataValues(dealProps);
  const results = [];

  for (const [fieldId, value] of Object.entries(metadataValues)) {
    const normalizedFieldId = Number(fieldId);

    try {
      const putResult = await updateContactMetadataField({
        contactId,
        fieldId: normalizedFieldId,
        value,
        crToken,
        crApiKey,
      });

      if (putResult.operation === "updated") {
        putResult.verification = await verifyContactMetadataField({
          contactId,
          fieldId: normalizedFieldId,
          crToken,
          crApiKey,
        });
      }

      results.push(putResult);
    } catch (error) {
      const meta = toErrorMeta(error);
      results.push({
        fieldId: normalizedFieldId,
        operation: "error",
        errorMessage: meta.errorMessage,
        responseDataSnippet: meta.responseDataSnippet || null,
      });
    }
  }

  return {
    totalFields: results.length,
    updatedCount: results.filter((r) => r.operation === "updated").length,
    skippedEmptyCount: results.filter((r) => r.operation === "skip_empty")
      .length,
    failedCount: results.filter((r) => r.operation === "error").length,
    failedFieldIds: results
      .filter((r) => r.operation === "error")
      .map((r) => r.fieldId),
    results,
  };
}

async function upsertClientToCr({ crToken, crApiKey, deal }) {
  const payload = transformDealToCrPayload(deal);
  const payloadHash = hashPayload(payload);
  const existingHash = deal?.properties?.last_sync_hash || null;
  const existingContactId = deal?.properties?.[CR_CLIENT_ID_PROPERTY] || null;

  if (existingHash && existingHash === payloadHash) {
    return {
      operation: "noop",
      crContactId: existingContactId ? String(existingContactId) : null,
      payload,
      payloadHash,
    };
  }

  if (existingContactId) {
    logInfo("Client workflow CR outbound request", {
      dealId: String(deal.id),
      operation: "update",
      crContactId: String(existingContactId),
      payload: sanitizePayloadForLog(payload),
    });

    await crRequest(`/contacts/client/${existingContactId}`, {
      method: "PUT",
      token: crToken,
      apiKey: crApiKey,
      body: payload,
    });

    return {
      operation: "update",
      crContactId: String(existingContactId),
      payload,
      payloadHash,
    };
  }

  validateCreatePayload(payload, deal.id);

  logInfo("Client workflow CR outbound request", {
    dealId: String(deal.id),
    operation: "create",
    crContactId: null,
    payload: sanitizePayloadForLog(payload),
  });

  const created = await crRequest("/contacts/client", {
    method: "POST",
    token: crToken,
    apiKey: crApiKey,
    body: payload,
  });

  const crContactId = extractCrContactId(created);

  if (!crContactId) {
    throw new Error("CentralReach create succeeded but returned no contactId");
  }

  return {
    operation: "create",
    crContactId,
    payload,
    payloadHash,
  };
}

export async function runClientWorkflow({ dealIds = [], secrets }) {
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

  const normalizedDealIds = Array.isArray(dealIds)
    ? dealIds.map((id) => String(id)).filter(Boolean)
    : [];

  if (!normalizedDealIds.length) {
    return {
      skipped: true,
      reason: "no_deal_ids",
      processedCount: 0,
      successCount: 0,
      errorCount: 0,
      noopCount: 0,
      results: [],
    };
  }

  logInfo("Starting client workflow run", {
    dealIds: normalizedDealIds,
    dealCount: normalizedDealIds.length,
    contactIdProperty: CR_CLIENT_ID_PROPERTY,
  });

  const crToken = await getOrCreateCrToken(secrets);
  const results = [];

  for (const dealId of normalizedDealIds) {
    try {
      logInfo("Processing client workflow deal", { dealId });

      const deal = await fetchDealForWorkflow(
        secrets.HUBSPOT_PRIVATE_APP_TOKEN,
        dealId
      );

      const syncResult = await upsertClientToCr({
        crToken,
        crApiKey: secrets.CR_API_KEY,
        deal,
      });

      let labelSyncResult = null;
      let metadataSyncSummary = null;

      if (syncResult.crContactId) {
        try {
          labelSyncResult = await syncClientLabels({
            contactId: syncResult.crContactId,
            stateValue: syncResult.payload?.StateProvince,
            crToken,
            crApiKey: secrets.CR_API_KEY,
          });

          logInfo("LABEL_SYNC_COMPLETE", {
            dealId,
            crContactId: syncResult.crContactId,
            ...labelSyncResult,
          });
        } catch (labelError) {
          const meta = toErrorMeta(labelError);

          labelSyncResult = {
            operation: "error",
            errorMessage: meta.errorMessage,
            responseDataSnippet: meta.responseDataSnippet || null,
          };

          logError("LABEL_SYNC_FAILED", {
            dealId,
            crContactId: syncResult.crContactId,
            ...meta,
          });
        }

        try {
          metadataSyncSummary = await syncClientMetadata({
            contactId: syncResult.crContactId,
            dealProps: deal.properties || {},
            crToken,
            crApiKey: secrets.CR_API_KEY,
          });

          logInfo("META_PUT_COMPLETE", {
            dealId,
            crContactId: syncResult.crContactId,
            updatedCount: metadataSyncSummary.updatedCount,
            skippedEmptyCount: metadataSyncSummary.skippedEmptyCount,
            failedCount: metadataSyncSummary.failedCount,
            failedFieldIds: metadataSyncSummary.failedFieldIds,
          });
        } catch (metadataError) {
          const meta = toErrorMeta(metadataError);

          metadataSyncSummary = {
            totalFields: 0,
            updatedCount: 0,
            skippedEmptyCount: 0,
            failedCount: 1,
            failedFieldIds: [],
            results: [],
            errorMessage: meta.errorMessage,
            responseDataSnippet: meta.responseDataSnippet || null,
          };

          logError("META_PUT_FAILED", {
            dealId,
            crContactId: syncResult.crContactId,
            ...meta,
          });
        }
      }

      await writeSuccessOrNoopWriteback({
        hubspotToken: secrets.HUBSPOT_PRIVATE_APP_TOKEN,
        dealId,
        crContactId: syncResult.crContactId,
        payloadHash: syncResult.payloadHash,
        status: syncResult.operation === "noop" ? "noop" : "success",
      });

      await putSuccessState("client", dealId, {
        status: syncResult.operation === "noop" ? "noop" : "success",
        extra: {
          operation: syncResult.operation,
          crContactId: syncResult.crContactId,
          payloadHash: syncResult.payloadHash,
          labelOperation: labelSyncResult?.operation || null,
          metadataUpdatedCount: metadataSyncSummary?.updatedCount ?? null,
          metadataFailedCount: metadataSyncSummary?.failedCount ?? null,
        },
      });

      await clearFailState("client", dealId);

      results.push({
        dealId,
        success: true,
        status: syncResult.operation === "noop" ? "noop" : "success",
        operation: syncResult.operation,
        crContactId: syncResult.crContactId,
        labelSyncResult,
        metadataSyncSummary,
      });

      logInfo("Client workflow deal success", {
        dealId,
        status: syncResult.operation === "noop" ? "noop" : "success",
        operation: syncResult.operation,
        crContactId: syncResult.crContactId,
      });
    } catch (error) {
      const errorMeta = toErrorMeta(error);

      logError("Client workflow deal failed", {
        dealId,
        ...errorMeta,
      });

      try {
        await writeErrorWriteback({
          hubspotToken: secrets.HUBSPOT_PRIVATE_APP_TOKEN,
          dealId,
          errorMessage: errorMeta.errorMessage,
        });
      } catch (writebackError) {
        logError("Client workflow HubSpot error writeback failed", {
          dealId,
          ...toErrorMeta(writebackError),
        });
      }

      try {
        await putFailState("client", dealId, {
          status: "error",
          message: errorMeta.errorMessage,
          extra: {
            errorName: errorMeta.errorName,
            httpStatus: errorMeta.httpStatus,
            responseDataSnippet: errorMeta.responseDataSnippet || null,
          },
        });
      } catch (failStateError) {
        logError("Client workflow fail-state write failed", {
          dealId,
          ...toErrorMeta(failStateError),
        });
      }

      results.push({
        dealId,
        success: false,
        status: "error",
        operation: "error",
        errorMessage: errorMeta.errorMessage,
        responseDataSnippet: errorMeta.responseDataSnippet || null,
      });
    }
  }

  const successCount = results.filter((r) => r.status === "success").length;
  const noopCount = results.filter((r) => r.status === "noop").length;
  const errorCount = results.filter((r) => r.status === "error").length;

  return {
    skipped: false,
    processedCount: normalizedDealIds.length,
    successCount,
    noopCount,
    errorCount,
    results,
  };
}

export default runClientWorkflow;