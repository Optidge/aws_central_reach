const HUBSPOT_BASE_URL =
  process.env.HUBSPOT_BASE_URL || "https://api.hubapi.com";

const DEFAULT_TIMEOUT_MS = 30000;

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

export function toHubSpotErrorMeta(error) {
  return {
    errorName: error?.name || "Error",
    errorMessage: redactPotentialPhi(safeString(error?.message, 900)),
    errorStack: safeString(error?.stack, 1200),
    httpStatus: error?.httpStatus || error?.status || null,
    responseData: error?.responseData || null,
  };
}

function normalizePath(path) {
  if (!path) throw new Error("HubSpot request path is required");
  return path.startsWith("/") ? path : `/${path}`;
}

function buildUrl(path, params = {}) {
  const url = new URL(`${HUBSPOT_BASE_URL}${normalizePath(path)}`);

  for (const [key, value] of Object.entries(params || {})) {
    if (value == null) continue;

    if (Array.isArray(value)) {
      url.searchParams.set(key, value.join(","));
    } else {
      url.searchParams.set(key, String(value));
    }
  }

  return url.toString();
}

async function parseResponse(response) {
  const text = await response.text();

  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text };
  }
}

export async function hubspotRequest(
  path,
  {
    method = "GET",
    token,
    body,
    params,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}
) {
  if (!token) {
    throw new Error("HubSpot token is required");
  }

  const url = buildUrl(path, params);

  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const data = await parseResponse(response);

  if (!response.ok) {
    const error = new Error(
      `HubSpot request failed: ${method} ${normalizePath(path)} ${response.status} ${response.statusText}`
    );
    error.httpStatus = response.status;
    error.status = response.status;
    error.responseData = data;
    throw error;
  }

  return data;
}

export async function testHubSpotAuth(token) {
  const data = await hubspotRequest("/account-info/v3/details", {
    method: "GET",
    token,
  });

  return {
    ok: true,
    portalId: data?.portalId ?? null,
    accountType: data?.accountType ?? null,
  };
}

export async function searchDeals({
  token,
  pipelineId,
  stageAllowlist,
  properties = [],
  limit = 50,
  after = null,
  sinceIso = null,
  includeLookback = true,
}) {
  const filters = [
    {
      propertyName: "pipeline",
      operator: "EQ",
      value: pipelineId,
    },
    {
      propertyName: "dealstage",
      operator: "IN",
      values: stageAllowlist,
    },
  ];

  if (includeLookback && sinceIso) {
    filters.push({
      propertyName: "hs_lastmodifieddate",
      operator: "GTE",
      value: sinceIso,
    });
  }

  const body = {
    filterGroups: [{ filters }],
    properties,
    sorts: [
      {
        propertyName: "hs_lastmodifieddate",
        direction: "DESCENDING",
      },
    ],
    limit,
    ...(after ? { after } : {}),
  };

  return hubspotRequest("/crm/v3/objects/deals/search", {
    method: "POST",
    token,
    body,
  });
}

export async function searchCustomObjectRecords({
  token,
  objectTypeId,
  pipelineId,
  stageAllowlist,
  properties = [],
  limit = 50,
  after = null,
  sinceIso = null,
  includeLookback = true,
  pipelineProperty = "hs_pipeline",
  stageProperty = "hs_pipeline_stage",
}) {
  const filters = [
    {
      propertyName: pipelineProperty,
      operator: "EQ",
      value: pipelineId,
    },
    {
      propertyName: stageProperty,
      operator: "IN",
      values: stageAllowlist,
    },
  ];

  if (includeLookback && sinceIso) {
    filters.push({
      propertyName: "hs_lastmodifieddate",
      operator: "GTE",
      value: sinceIso,
    });
  }

  const body = {
    filterGroups: [{ filters }],
    properties,
    sorts: [
      {
        propertyName: "hs_lastmodifieddate",
        direction: "DESCENDING",
      },
    ],
    limit,
    ...(after ? { after } : {}),
  };

  return hubspotRequest(`/crm/v3/objects/${objectTypeId}/search`, {
    method: "POST",
    token,
    body,
  });
}

export async function getDealById(token, dealId, properties = []) {
  return hubspotRequest(`/crm/v3/objects/deals/${dealId}`, {
    method: "GET",
    token,
    params: properties.length
      ? { properties: properties.join(",") }
      : undefined,
  });
}

export async function updateDealProperties(token, dealId, properties) {
  return hubspotRequest(`/crm/v3/objects/deals/${dealId}`, {
    method: "PATCH",
    token,
    body: { properties },
  });
}

export async function getObjectById(token, objectTypeId, objectId, properties = []) {
  return hubspotRequest(`/crm/v3/objects/${objectTypeId}/${objectId}`, {
    method: "GET",
    token,
    params: properties.length
      ? { properties: properties.join(",") }
      : undefined,
  });
}

export async function updateObjectProperties(
  token,
  objectTypeId,
  objectId,
  properties
) {
  return hubspotRequest(`/crm/v3/objects/${objectTypeId}/${objectId}`, {
    method: "PATCH",
    token,
    body: { properties },
  });
}

export {
  HUBSPOT_BASE_URL,
};