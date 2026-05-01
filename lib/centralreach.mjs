import {
    getCrTokenCache,
    setCrTokenCache,
  } from "../lib/dynamo.mjs";
  
  export const CR_BASE_URL =
    process.env.CR_BASE_URL || "https://partners-api.centralreach.com/enterprise/v1";
  
  export const CR_TOKEN_URL =
    process.env.CR_TOKEN_URL || "https://login.centralreach.com/connect/token";
  
  export const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || "30000");
  
  export function logCrInfo(message, meta = {}) {
    console.log(
      JSON.stringify({
        level: "info",
        timestamp: new Date().toISOString(),
        message,
        ...meta,
      })
    );
  }
  
  export function logCrError(message, meta = {}) {
    console.error(
      JSON.stringify({
        level: "error",
        timestamp: new Date().toISOString(),
        message,
        ...meta,
      })
    );
  }
  
  export function safeString(value, max = 900) {
    if (value == null) return null;
    const str = typeof value === "string" ? value : JSON.stringify(value);
    return str.length > max ? `${str.slice(0, max)}...(truncated)` : str;
  }
  
  export function redactPotentialPhi(str) {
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
  
  export function sanitizeCrResponseForLog(data) {
    return redactPotentialPhi(safeString(data, 1200));
  }
  
  export function sanitizePayloadForLog(payload) {
    if (payload == null) return null;
  
    if (Array.isArray(payload)) {
      return payload.map((item) => sanitizePayloadForLog(item));
    }
  
    if (typeof payload !== "object") {
      return redactPotentialPhi(safeString(payload, 200));
    }
  
    const clone = { ...payload };
  
    for (const key of Object.keys(clone)) {
      const normalizedKey = String(key).toLowerCase();
  
      if (
        /(name|email|address|street|city|postal|zip|phone|birth|dob|guardian)/.test(
          normalizedKey
        )
      ) {
        if (normalizedKey.includes("email")) {
          clone[key] = "[REDACTED_EMAIL]";
        } else if (normalizedKey.includes("phone")) {
          clone[key] = "[REDACTED_PHONE]";
        } else {
          clone[key] = "[REDACTED]";
        }
        continue;
      }
  
      if (typeof clone[key] === "object" && clone[key] !== null) {
        clone[key] = sanitizePayloadForLog(clone[key]);
      } else if (typeof clone[key] === "string") {
        clone[key] = redactPotentialPhi(safeString(clone[key], 200));
      }
    }
  
    return clone;
  }
  
  export function toCentralReachErrorMeta(error) {
    return {
      errorName: error?.name || "Error",
      errorCode: error?.code || null,
      errorMessage: redactPotentialPhi(safeString(error?.message, 900)),
      errorStack: safeString(error?.stack, 1200),
      httpStatus: error?.httpStatus || error?.status || null,
      responseDataSnippet: sanitizeCrResponseForLog(error?.responseData),
    };
  }
  
  export function buildCrHeaders({ token, apiKey }) {
    return {
      Authorization: `Bearer ${token}`,
      "x-api-key": apiKey,
      Accept: "application/json",
      "Content-Type": "application/json",
    };
  }
  
  export async function parseJsonResponse(response) {
    const text = await response.text();
  
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return { raw: text };
    }
  }
  
  export async function fetchCrToken({
    clientId,
    clientSecret,
    tokenUrl = CR_TOKEN_URL,
    timeoutMs = REQUEST_TIMEOUT_MS,
  }) {
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      scope: "cr-api",
    });
  
    const response = await fetch(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      signal: AbortSignal.timeout(timeoutMs),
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
      tokenType: data.token_type || "Bearer",
    };
  }
  
  export async function getCrToken(
    secrets,
    {
      minValidityMs = 60000,
      timeoutMs = REQUEST_TIMEOUT_MS,
      logContext = null,
    } = {}
  ) {
    const cached = await getCrTokenCache({ minValidityMs });
  
    if (cached?.token) {
      logCrInfo("CR token cache hit", {
        ...(logContext || {}),
      });
  
      return cached.token;
    }
  
    logCrInfo("CR token cache miss; fetching new token", {
      ...(logContext || {}),
    });
  
    const fresh = await fetchCrToken({
      clientId: secrets.CR_CLIENT_ID,
      clientSecret: secrets.CR_CLIENT_SECRET,
      timeoutMs,
    });
  
    await setCrTokenCache(fresh.accessToken, {
      expiresInSeconds: fresh.expiresIn,
    });
  
    logCrInfo("CR token fetch success", {
      ...(logContext || {}),
      expiresIn: fresh.expiresIn,
      tokenType: fresh.tokenType,
    });
  
    return fresh.accessToken;
  }
  
  export async function crRequestDetailed(
    path,
    {
      method = "GET",
      token,
      apiKey,
      body,
      timeoutMs = REQUEST_TIMEOUT_MS,
      logContext = null,
      suppressRequestLog = false,
    } = {}
  ) {
    const url = `${CR_BASE_URL}${path}`;
  
    if (!suppressRequestLog) {
      logCrInfo("CR outbound request", {
        method,
        path,
        ...(logContext || {}),
        payload: body ? sanitizePayloadForLog(body) : null,
      });
    }
  
    const response = await fetch(url, {
      method,
      headers: buildCrHeaders({ token, apiKey }),
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  
    const data = await parseJsonResponse(response);
  
    if (!response.ok) {
      const error = new Error(
        `CentralReach request failed: ${method} ${path} ${response.status} ${response.statusText}`
      );
      error.httpStatus = response.status;
      error.status = response.status;
      error.responseData = data;
  
      logCrError("CR request failed", {
        method,
        path,
        ...(logContext || {}),
        ...toCentralReachErrorMeta(error),
      });
  
      throw error;
    }
  
    return {
      status: response.status,
      data,
    };
  }
  
  export async function crRequest(path, options = {}) {
    const result = await crRequestDetailed(path, options);
    return result.data;
  }
  
  export function extractCrContactId(data) {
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
  
  export function responseLooksNotFound(data) {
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
  
  export function buildCentralReachContactUrl(contactId) {
    const id = String(contactId || "").trim();
    if (!id) return null;
    return `https://members.centralreach.com/#contacts/details/?id=${id}`;
  }
  
  export function extractLabelIdsFromResponse(data) {
    const labels = Array.isArray(data?.labels) ? data.labels : [];
    return labels
      .map((label) => Number(label?.labelId ?? label?.id ?? label))
      .filter((id) => Number.isFinite(id));
  }
  
  export function mergeUniqueNumericIds(values) {
    return Array.from(
      new Set(
        values
          .map((value) => Number(value))
          .filter((value) => Number.isFinite(value))
      )
    );
  }
  
  export async function getContactLabelIds({
    contactId,
    crToken,
    crApiKey,
    logContext = null,
  }) {
    const result = await crRequestDetailed(`/contacts/${contactId}/labels`, {
      method: "GET",
      token: crToken,
      apiKey: crApiKey,
      logContext,
    });
  
    return extractLabelIdsFromResponse(result.data);
  }
  
  export async function postContactLabels({
    contactId,
    labelIds,
    crToken,
    crApiKey,
    logContext = null,
  }) {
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
        logContext,
      });
  
      return { operation: "updated", bodyShape: "labels[]" };
    } catch (error) {
      if (error?.httpStatus !== 400) throw error;
  
      logCrInfo("CR labels body fallback", {
        ...(logContext || {}),
        contactId: String(contactId),
        fromBodyShape: "labels[]",
        toBodyShape: "labelIds[]",
      });
  
      await crRequestDetailed(`/contacts/${contactId}/labels`, {
        method: "POST",
        token: crToken,
        apiKey: crApiKey,
        body: { labelIds: normalizedLabelIds },
        logContext,
      });
  
      return { operation: "updated", bodyShape: "labelIds[]" };
    }
  }
  
  export function metadataPutBody(value, fieldType = "Input") {
    const normalizedValue = String(value).trim();
  
    if (fieldType === "TextArea") {
      return { textAreaValue: normalizedValue };
    }
  
    return { inputValue: normalizedValue };
  }
  
  export async function putContactMetadataField({
    contactId,
    fieldId,
    value,
    crToken,
    crApiKey,
    fieldType = "Input",
    logContext = null,
  }) {
    const normalizedFieldId = Number(fieldId);
  
    if (value === undefined || value === null || String(value).trim() === "") {
      logCrInfo("CR metadata skip empty", {
        ...(logContext || {}),
        contactId: String(contactId),
        fieldId: normalizedFieldId,
      });
  
      return {
        fieldId: normalizedFieldId,
        operation: "skip_empty",
      };
    }
  
    const body = metadataPutBody(value, fieldType);
  
    try {
      const response = await crRequestDetailed(
        `/contacts/${contactId}/metadata/${normalizedFieldId}`,
        {
          method: "PUT",
          token: crToken,
          apiKey: crApiKey,
          body,
          logContext: {
            ...(logContext || {}),
            contactId: String(contactId),
            fieldId: normalizedFieldId,
          },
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
  
      logCrInfo("CR metadata route fallback", {
        ...(logContext || {}),
        contactId: String(contactId),
        fieldId: normalizedFieldId,
        fromRoute: "/contacts/{ContactId}/metadata/{FieldId}",
        toRoute: "/contacts/client/{ContactId}/metadata/{FieldId}",
      });
  
      const response = await crRequestDetailed(
        `/contacts/client/${contactId}/metadata/${normalizedFieldId}`,
        {
          method: "PUT",
          token: crToken,
          apiKey: crApiKey,
          body,
          logContext: {
            ...(logContext || {}),
            contactId: String(contactId),
            fieldId: normalizedFieldId,
          },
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
  
  export function getMetadataValuePreview(metadataField) {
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
  
  export async function verifyContactMetadataField({
    contactId,
    fieldId,
    crToken,
    crApiKey,
    logContext = null,
  }) {
    const normalizedFieldId = Number(fieldId);
  
    try {
      const response = await crRequestDetailed(`/contacts/${contactId}/metadata`, {
        method: "GET",
        token: crToken,
        apiKey: crApiKey,
        logContext: {
          ...(logContext || {}),
          contactId: String(contactId),
          fieldId: normalizedFieldId,
        },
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
          verifyError: toCentralReachErrorMeta(error).errorMessage,
        };
      }
  
      try {
        const response = await crRequestDetailed(
          `/contacts/client/${contactId}/metadata`,
          {
            method: "GET",
            token: crToken,
            apiKey: crApiKey,
            logContext: {
              ...(logContext || {}),
              contactId: String(contactId),
              fieldId: normalizedFieldId,
            },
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
          verifyError: toCentralReachErrorMeta(fallbackError).errorMessage,
        };
      }
    }
  }