import {
    acquireLease,
    releaseLease,
    hasDedupeKey,
    putDedupeKey,
  } from "../lib/dynamo.mjs";
  
  const HUBSPOT_BASE_URL =
    process.env.HUBSPOT_BASE_URL || "https://api.hubapi.com";
  
  // Deals / Client flow
  const HS_PIPELINE_ID_TEST = "851341465";
  const HS_STAGE_ALLOWLIST_TEST = [
    "1268817225",
    "1268817226",
    "1268817227",
    "1268817228",
    "1268817229",
    "1268817230",
    "1268817231",
    "1268817232",
    "1268817233",
    "1268817234",
    "1268817235",
  ];
  
  const HS_PIPELINE_ID_PROD = "default";
  const HS_STAGE_ALLOWLIST_PROD = [
    "1213733979",
    "1213681739",
    "1216864594",
    "1266305408",
    "1266305409",
    "1263094171",
    "1136629068",
    "1263175192",
    "1278256273",
    "1278121498",
    "closedwon",
    "1310034488",
    "closedlost",
    "1136629070",
    "1315313037",
  ];
  
  // BT/RBT
  const HS_OBJECT_TYPE_ID_TEST = "2-55656309";
  const HS_BT_RBT_PIPELINE_ID_TEST = "851341475";
  const BT_RBT_STAGE_ALLOWLIST_TEST = [
    "1268817294",
    "1268817295",
    "1268817296",
    "1268817297",
    "1268817298",
  ];
  
  // BCBA
  const HS_BCBA_OBJECT_TYPE_ID_TEST = "2-55656302";
  const HS_BCBA_PIPELINE_ID_TEST = "876724575";
  const HS_BCBA_STAGE_ALLOWLIST_TEST = [
    "1314109614",
    "1314109318",
    "1314109615",
    "1314110003",
    "1314110004",
    "1314796081",
    "1314109317",
  ];
  
  const COMBINED_LOCK_NAME = "combined_intake_queue";
  const SEARCH_LIMIT = 50;
  const SEARCH_TIMEOUT_MS = 30000;
  const RETRY_MAX_ATTEMPTS = 2;
  const RETRY_BASE_DELAY_MS = 250;
  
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
  
  function safeString(value, max = 800) {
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
      errorMessage: redactPotentialPhi(safeString(error?.message, 900)),
      errorStack: safeString(error?.stack, 1200),
      httpStatus: error?.httpStatus || error?.status || null,
    };
  }
  
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  
  function parseTimestamp(value) {
    if (!value) return null;
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : null;
  }
  
  function parseBool(value) {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      return normalized === "true" || normalized === "1" || normalized === "yes";
    }
    if (typeof value === "number") return value === 1;
    return false;
  }
  
  function shouldSyncSimple(candidate) {
    const props = candidate?.properties || {};
    const hsLast = parseTimestamp(props.hs_lastmodifieddate);
    const lastWrite = parseTimestamp(props.integration_last_write);
  
    if (!lastWrite) return true;
    if (!hsLast) return false;
    return hsLast > lastWrite;
  }
  
  function shouldSyncBcba(candidate) {
    const props = candidate?.properties || {};
    const hsLast = parseTimestamp(props.hs_lastmodifieddate);
    const lastWrite = parseTimestamp(props.integration_last_write);
    const updatedByIntegration = parseBool(props.updated_by_integration);
  
    if (!lastWrite) return true;
    if (!hsLast) return false;
  
    if (updatedByIntegration) {
      if (hsLast <= lastWrite) return false;
      return true;
    }
  
    return hsLast > lastWrite;
  }
  
  function stageAllowlistByPipeline(pipelineId) {
    return pipelineId === HS_PIPELINE_ID_PROD
      ? HS_STAGE_ALLOWLIST_PROD
      : HS_STAGE_ALLOWLIST_TEST;
  }
  
  function getEnvInt(name, fallback) {
    const value = Number(process.env[name] || fallback);
    return Number.isFinite(value) ? value : fallback;
  }
  
  function getEnvJsonArray(name, fallbackArray) {
    const raw = process.env[name];
    if (!raw) return fallbackArray;
  
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String) : fallbackArray;
    } catch {
      return fallbackArray;
    }
  }
  
  function buildConfig() {
    const hsDealPipelineId =
      process.env.HS_DEAL_PIPELINE_ID || HS_PIPELINE_ID_TEST;
  
    return {
      lookbackMinutes: getEnvInt("LOOKBACK_MINUTES", 15),
      maxSearchRequestsPerSection: getEnvInt(
        "MAX_SEARCH_REQUESTS_PER_SECTION",
        1
      ),
      maxDealsPerRun: getEnvInt("MAX_DEALS_PER_RUN", 15),
      maxBcbaPerRun: getEnvInt("MAX_BCBA_PER_RUN", 15),
      maxBtRbtPerRun: getEnvInt("MAX_BT_RBT_PER_RUN", 15),
  
      hsDealPipelineId,
      hsDealStageAllowlist: getEnvJsonArray(
        "HS_STAGE_ALLOWLIST_JSON",
        stageAllowlistByPipeline(hsDealPipelineId)
      ),
  
      hsBtRbtObjectTypeId:
        process.env.HS_BT_RBT_OBJECT_TYPE_ID || HS_OBJECT_TYPE_ID_TEST,
      hsBtRbtPipelineId:
        process.env.HS_BT_RBT_PIPELINE_ID || HS_BT_RBT_PIPELINE_ID_TEST,
      hsBtRbtStageAllowlist: getEnvJsonArray(
        "HS_BT_RBT_STAGE_ALLOWLIST_JSON",
        BT_RBT_STAGE_ALLOWLIST_TEST
      ),
  
      hsBcbaObjectTypeId:
        process.env.HS_BCBA_OBJECT_TYPE_ID || HS_BCBA_OBJECT_TYPE_ID_TEST,
      hsBcbaPipelineId:
        process.env.HS_BCBA_PIPELINE_ID || HS_BCBA_PIPELINE_ID_TEST,
      hsBcbaStageAllowlist: getEnvJsonArray(
        "HS_BCBA_STAGE_ALLOWLIST_JSON",
        HS_BCBA_STAGE_ALLOWLIST_TEST
      ),
    };
  }
  
  function extractErrorSignals(error) {
    const data = error?.responseData || {};
    const messages = [];
    const contextKeys = [];
  
    if (typeof error?.message === "string") messages.push(error.message);
    if (typeof data?.message === "string") messages.push(data.message);
    if (typeof data?.category === "string") messages.push(data.category);
    if (typeof data?.subCategory === "string") messages.push(data.subCategory);
  
    if (Array.isArray(data?.errors)) {
      for (const err of data.errors) {
        if (typeof err?.message === "string") messages.push(err.message);
        if (typeof err?.subCategory === "string") messages.push(err.subCategory);
        if (err?.context && typeof err.context === "object") {
          contextKeys.push(...Object.keys(err.context));
        }
      }
    }
  
    return {
      messageBlob: messages.join(" ").toLowerCase(),
      contextKeys: contextKeys.map((k) => String(k).toLowerCase()),
    };
  }
  
  function isLikelyLookbackFilterError(error) {
    const status = error?.httpStatus;
    if (status !== 400 && status !== 422) return false;
  
    const { messageBlob, contextKeys } = extractErrorSignals(error);
    if (contextKeys.includes("hs_lastmodifieddate")) return true;
  
    return (
      messageBlob.includes("hs_lastmodifieddate") &&
      (messageBlob.includes("invalid") ||
        messageBlob.includes("unknown") ||
        messageBlob.includes("filter") ||
        messageBlob.includes("property") ||
        messageBlob.includes("validation"))
    );
  }
  
  function isRetryableHubspotError(error) {
    const status = error?.httpStatus;
    return (
      status === 429 ||
      status === 500 ||
      status === 502 ||
      status === 503 ||
      status === 504
    );
  }
  
  async function hubspotSearch({ token, objectPath, payload }) {
    const url = `${HUBSPOT_BASE_URL}${objectPath}`;
  
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    });
  
    const text = await response.text();
    let data = null;
  
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
  
    if (!response.ok) {
      const error = new Error(
        `HubSpot search failed: ${response.status} ${response.statusText}`
      );
      error.httpStatus = response.status;
      error.status = response.status;
      error.responseData = data;
      throw error;
    }
  
    return data;
  }
  
  function buildSearchPayload(payloadBase, { sinceIso, after, useLookback }) {
    const filterGroups = (payloadBase.filterGroups || []).map((group) => {
      const filters = [...(group.filters || [])];
  
      if (useLookback) {
        filters.push({
          propertyName: "hs_lastmodifieddate",
          operator: "GTE",
          value: sinceIso,
        });
      }
  
      return { ...group, filters };
    });
  
    return {
      ...payloadBase,
      filterGroups,
      ...(after ? { after } : {}),
    };
  }
  
  async function postSearchWithRetry({
    token,
    objectPath,
    payload,
    maxAttempts = RETRY_MAX_ATTEMPTS,
  }) {
    let attempt = 0;
  
    while (attempt < maxAttempts) {
      attempt += 1;
  
      try {
        const response = await hubspotSearch({
          token,
          objectPath,
          payload,
        });
  
        return {
          response,
          requestCount: attempt,
        };
      } catch (error) {
        if (attempt >= maxAttempts || !isRetryableHubspotError(error)) {
          error.requestCount = attempt;
          throw error;
        }
  
        const jitterMs = Math.floor(Math.random() * 120);
        const backoffMs = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1) + jitterMs;
        await sleep(backoffMs);
      }
    }
  
    throw new Error("Unexpected retry termination");
  }
  
  async function searchWithLookbackFallback({
    token,
    objectPath,
    payloadBase,
    sinceIso,
    after,
    useLookback,
    onLookbackRejected,
  }) {
    let requestCount = 0;
  
    const payload = buildSearchPayload(payloadBase, {
      sinceIso,
      after,
      useLookback,
    });
  
    try {
      const result = await postSearchWithRetry({
        token,
        objectPath,
        payload,
      });
  
      return {
        response: result.response,
        requestCount: result.requestCount,
        lookbackRejected: false,
        useLookbackNext: useLookback,
      };
    } catch (error) {
      requestCount += error?.requestCount || 1;
  
      if (!useLookback || !isLikelyLookbackFilterError(error)) {
        error.requestCount = requestCount;
        throw error;
      }
  
      if (typeof onLookbackRejected === "function") {
        onLookbackRejected(error);
      }
  
      const fallbackPayload = buildSearchPayload(payloadBase, {
        sinceIso,
        after,
        useLookback: false,
      });
  
      const fallbackResult = await postSearchWithRetry({
        token,
        objectPath,
        payload: fallbackPayload,
      });
  
      return {
        response: fallbackResult.response,
        requestCount: requestCount + fallbackResult.requestCount,
        lookbackRejected: true,
        useLookbackNext: false,
      };
    }
  }
  
  function buildErrorLog({
    section,
    stage,
    error,
    recordId = null,
    hsLastModifiedDate = null,
    extra = null,
  }) {
    return {
      workflow: "combined-intake-poller",
      section,
      stage,
      recordId,
      hsLastModifiedDate,
      timestamp: new Date().toISOString(),
      ...(extra ? { extra } : {}),
      ...toErrorMeta(error),
    };
  }
  
  async function processSection({
    section,
    token,
    objectPath,
    payloadBase,
    shouldSync,
    moduleName,
    targetIds,
    maxPerRun,
    maxSearchRequestsPerSection,
    sinceIso,
    metrics,
    errors,
    errorCounts,
  }) {
    let after = null;
    let useLookback = true;
  
    const reportSectionError = ({
      stage,
      error,
      recordId = null,
      hsLastModifiedDate = null,
      extra = null,
    }) => {
      const errorMeta = buildErrorLog({
        section,
        stage,
        error,
        recordId,
        hsLastModifiedDate,
        extra,
      });
  
      errors.push(errorMeta);
      errorCounts[section] += 1;
      metrics.errors += 1;
    };
  
    while (
      targetIds.length < maxPerRun &&
      metrics.requests < maxSearchRequestsPerSection
    ) {
      const searchResult = await searchWithLookbackFallback({
        token,
        objectPath,
        payloadBase,
        sinceIso,
        after,
        useLookback,
        onLookbackRejected: (error) => {
          reportSectionError({
            stage: `${section}-search-lookback-rejected`,
            error,
            extra: { sinceIso },
          });
        },
      });
  
      metrics.requests += searchResult.requestCount;
      useLookback = searchResult.useLookbackNext;
  
      const candidates = searchResult.response?.results || [];
      metrics.fetched += candidates.length;
  
      for (const candidate of candidates) {
        if (targetIds.length >= maxPerRun) break;
  
        if (!shouldSync(candidate)) {
          metrics.skippedSync += 1;
          continue;
        }
  
        const recordId = candidate?.id || candidate?.properties?.hs_object_id;
        const hsLastModifiedDate = candidate?.properties?.hs_lastmodifieddate;
  
        if (!recordId || !hsLastModifiedDate) {
          metrics.skippedSync += 1;
          continue;
        }
  
        const alreadyProcessed = await hasDedupeKey(
          moduleName,
          recordId,
          hsLastModifiedDate
        );
  
        if (alreadyProcessed) {
          metrics.skippedDedupe += 1;
          continue;
        }
  
        try {
          await putDedupeKey(moduleName, recordId, hsLastModifiedDate);
          targetIds.push(String(recordId));
          metrics.queued += 1;
        } catch (error) {
          reportSectionError({
            stage: `${section}-queue`,
            error,
            recordId: String(recordId),
            hsLastModifiedDate: String(hsLastModifiedDate),
          });
        }
      }
  
      after = searchResult.response?.paging?.next?.after || null;
      if (!after) break;
    }
  }
  
  export async function runCombinedPoller({ hubspotToken }) {
    if (!hubspotToken) {
      throw new Error("Missing required hubspotToken");
    }
  
    const config = buildConfig();
  
    const dealIdsToSync = [];
    const bcbaRecordIdsToSync = [];
    const btRbtRecordIdsToSync = [];
    const errors = [];
    const errorCounts = {
      deals: 0,
      bcba: 0,
      btRbt: 0,
    };
  
    const metricsBySection = {
      deals: {
        requests: 0,
        fetched: 0,
        skippedSync: 0,
        skippedDedupe: 0,
        queued: 0,
        errors: 0,
      },
      bcba: {
        requests: 0,
        fetched: 0,
        skippedSync: 0,
        skippedDedupe: 0,
        queued: 0,
        errors: 0,
      },
      btRbt: {
        requests: 0,
        fetched: 0,
        skippedSync: 0,
        skippedDedupe: 0,
        queued: 0,
        errors: 0,
      },
    };
  
    const lease = await acquireLease(COMBINED_LOCK_NAME);
  
    if (!lease.acquired) {
      return {
        skipped: true,
        reason: "lock_exists",
        queuedCounts: {
          deals: 0,
          bcba: 0,
          btRbt: 0,
        },
        errorCounts,
        dealIdsToSync,
        bcbaRecordIdsToSync,
        btRbtRecordIdsToSync,
        errors,
        metricsBySection,
      };
    }
  
    try {
      const sinceIso = new Date(
        Date.now() - config.lookbackMinutes * 60 * 1000
      ).toISOString();
  
      // Deals / client
      try {
        await processSection({
          section: "deals",
          token: hubspotToken,
          objectPath: "/crm/v3/objects/deals/search",
          payloadBase: {
            filterGroups: [
              {
                filters: [
                  {
                    propertyName: "pipeline",
                    operator: "EQ",
                    value: config.hsDealPipelineId,
                  },
                  {
                    propertyName: "dealstage",
                    operator: "IN",
                    values: config.hsDealStageAllowlist,
                  },
                ],
              },
            ],
            properties: [
              "hs_object_id",
              "hs_lastmodifieddate",
              "integration_last_write",
            ],
            sorts: [
              {
                propertyName: "hs_lastmodifieddate",
                direction: "DESCENDING",
              },
            ],
            limit: SEARCH_LIMIT,
          },
          shouldSync: shouldSyncSimple,
          moduleName: "client",
          targetIds: dealIdsToSync,
          maxPerRun: config.maxDealsPerRun,
          maxSearchRequestsPerSection: config.maxSearchRequestsPerSection,
          sinceIso,
          metrics: metricsBySection.deals,
          errors,
          errorCounts,
        });
      } catch (error) {
        errors.push(
          buildErrorLog({
            section: "deals",
            stage: "deals-search",
            error,
          })
        );
        errorCounts.deals += 1;
        metricsBySection.deals.errors += 1;
      }
  
      logInfo("Combined poller section metrics", {
        section: "deals",
        ...metricsBySection.deals,
      });
  
      // BCBA
      try {
        await processSection({
          section: "bcba",
          token: hubspotToken,
          objectPath: `/crm/v3/objects/${config.hsBcbaObjectTypeId}/search`,
          payloadBase: {
            filterGroups: [
              {
                filters: [
                  {
                    propertyName: "hs_pipeline",
                    operator: "EQ",
                    value: config.hsBcbaPipelineId,
                  },
                  {
                    propertyName: "hs_pipeline_stage",
                    operator: "IN",
                    values: config.hsBcbaStageAllowlist,
                  },
                ],
              },
            ],
            properties: [
              "hs_object_id",
              "hs_lastmodifieddate",
              "updated_by_integration",
              "integration_last_write",
              "last_sync_hash",
              "last_sync_at",
              "last_sync_status",
              "last_sync_error",
            ],
            sorts: [
              {
                propertyName: "hs_lastmodifieddate",
                direction: "DESCENDING",
              },
            ],
            limit: SEARCH_LIMIT,
          },
          shouldSync: shouldSyncBcba,
          moduleName: "bcba",
          targetIds: bcbaRecordIdsToSync,
          maxPerRun: config.maxBcbaPerRun,
          maxSearchRequestsPerSection: config.maxSearchRequestsPerSection,
          sinceIso,
          metrics: metricsBySection.bcba,
          errors,
          errorCounts,
        });
      } catch (error) {
        errors.push(
          buildErrorLog({
            section: "bcba",
            stage: "bcba-search",
            error,
          })
        );
        errorCounts.bcba += 1;
        metricsBySection.bcba.errors += 1;
      }
  
      logInfo("Combined poller section metrics", {
        section: "bcba",
        ...metricsBySection.bcba,
      });
  
      // BT / RBT
      try {
        await processSection({
          section: "btRbt",
          token: hubspotToken,
          objectPath: `/crm/v3/objects/${config.hsBtRbtObjectTypeId}/search`,
          payloadBase: {
            filterGroups: [
              {
                filters: [
                  {
                    propertyName: "hs_pipeline",
                    operator: "EQ",
                    value: config.hsBtRbtPipelineId,
                  },
                  {
                    propertyName: "hs_pipeline_stage",
                    operator: "IN",
                    values: config.hsBtRbtStageAllowlist,
                  },
                ],
              },
            ],
            properties: [
              "hs_object_id",
              "hs_lastmodifieddate",
              "integration_last_write",
            ],
            sorts: [
              {
                propertyName: "hs_lastmodifieddate",
                direction: "DESCENDING",
              },
            ],
            limit: SEARCH_LIMIT,
          },
          shouldSync: shouldSyncSimple,
          moduleName: "rtbt",
          targetIds: btRbtRecordIdsToSync,
          maxPerRun: config.maxBtRbtPerRun,
          maxSearchRequestsPerSection: config.maxSearchRequestsPerSection,
          sinceIso,
          metrics: metricsBySection.btRbt,
          errors,
          errorCounts,
        });
      } catch (error) {
        errors.push(
          buildErrorLog({
            section: "btRbt",
            stage: "btRbt-search",
            error,
          })
        );
        errorCounts.btRbt += 1;
        metricsBySection.btRbt.errors += 1;
      }
  
      logInfo("Combined poller section metrics", {
        section: "btRbt",
        ...metricsBySection.btRbt,
      });
  
      return {
        skipped: false,
        queuedCounts: {
          deals: dealIdsToSync.length,
          bcba: bcbaRecordIdsToSync.length,
          btRbt: btRbtRecordIdsToSync.length,
        },
        errorCounts,
        dealIdsToSync,
        bcbaRecordIdsToSync,
        btRbtRecordIdsToSync,
        errors,
        metricsBySection,
        configUsed: {
          lookbackMinutes: config.lookbackMinutes,
          maxSearchRequestsPerSection: config.maxSearchRequestsPerSection,
          maxDealsPerRun: config.maxDealsPerRun,
          maxBcbaPerRun: config.maxBcbaPerRun,
          maxBtRbtPerRun: config.maxBtRbtPerRun,
          hsDealPipelineId: config.hsDealPipelineId,
          hsDealStageAllowlist: config.hsDealStageAllowlist,
          hsBtRbtObjectTypeId: config.hsBtRbtObjectTypeId,
          hsBtRbtPipelineId: config.hsBtRbtPipelineId,
          hsBtRbtStageAllowlist: config.hsBtRbtStageAllowlist,
          hsBcbaObjectTypeId: config.hsBcbaObjectTypeId,
          hsBcbaPipelineId: config.hsBcbaPipelineId,
          hsBcbaStageAllowlist: config.hsBcbaStageAllowlist,
        },
      };
    } catch (error) {
      logError("Combined poller failed", toErrorMeta(error));
      throw error;
    } finally {
      try {
        await releaseLease(COMBINED_LOCK_NAME);
      } catch (error) {
        logError("Failed to release combined poller lease", toErrorMeta(error));
      }
    }
  }
  
  export default runCombinedPoller;