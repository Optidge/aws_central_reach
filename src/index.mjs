import { getSecrets } from "../lib/secrets.mjs";
import { testHubSpotAuth } from "../lib/hubspot.mjs";
import { runCombinedPoller } from "../flows/combined_poller.mjs";
import { runClientWorkflow } from "../flows/client_workflow.mjs";
import { runRtRbtWorkflow } from "../flows/rtrbt_workflow.mjs";
import { runBcbaWorkflow } from "../flows/bcba_workflow.mjs";

const CR_TOKEN_URL =
  process.env.CR_TOKEN_URL || "https://login.centralreach.com/connect/token";

const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || "30000");

function safeString(value, max = 1000) {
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

async function testCentralReach({ clientId, clientSecret }) {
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

  const text = await response.text();
  let data = null;

  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }

  if (!response.ok) {
    const error = new Error(
      `CentralReach auth test failed: ${response.status} ${response.statusText}`
    );
    error.httpStatus = response.status;
    error.status = response.status;
    error.responseData = data;
    throw error;
  }

  if (!data?.access_token) {
    throw new Error("CentralReach auth test failed: access_token missing");
  }

  return {
    ok: true,
    tokenType: data?.token_type ?? null,
    expiresIn: data?.expires_in ?? null,
  };
}

export const handler = async () => {
  try {
    logInfo("Starting combined poller + workflow run");

    const secrets = await getSecrets();

    const keysPresent = {
      CR_CLIENT_ID: Boolean(secrets.CR_CLIENT_ID),
      CR_CLIENT_SECRET: Boolean(secrets.CR_CLIENT_SECRET),
      CR_API_KEY: Boolean(secrets.CR_API_KEY),
      HUBSPOT_PRIVATE_APP_TOKEN: Boolean(secrets.HUBSPOT_PRIVATE_APP_TOKEN),
    };

    logInfo("Secrets loaded", {
      secretId: secrets.secretId,
      keysPresent,
    });

    const hubspot = await testHubSpotAuth(secrets.HUBSPOT_PRIVATE_APP_TOKEN);
    logInfo("HubSpot auth success", {
      portalId: hubspot.portalId,
      accountType: hubspot.accountType,
    });

    const cr = await testCentralReach({
      clientId: secrets.CR_CLIENT_ID,
      clientSecret: secrets.CR_CLIENT_SECRET,
    });
    logInfo("CentralReach auth success", {
      tokenType: cr.tokenType,
      expiresIn: cr.expiresIn,
    });

    const pollerResult = await runCombinedPoller({
      hubspotToken: secrets.HUBSPOT_PRIVATE_APP_TOKEN,
    });

    logInfo("Combined poller completed", {
      skipped: pollerResult?.skipped ?? false,
      queuedCounts: pollerResult?.queuedCounts || null,
      errorCounts: pollerResult?.errorCounts || null,
    });

    const dealIdsToSync = pollerResult?.dealIdsToSync || [];
    const btRbtRecordIdsToSync = pollerResult?.btRbtRecordIdsToSync || [];
    const bcbaRecordIdsToSync = pollerResult?.bcbaRecordIdsToSync || [];

    let clientWorkflowResult = {
      skipped: true,
      reason: "no_deal_ids",
      processedCount: 0,
      successCount: 0,
      noopCount: 0,
      errorCount: 0,
      results: [],
    };

    let rtRbtWorkflowResult = {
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

    let bcbaWorkflowResult = {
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

    if (dealIdsToSync.length > 0) {
      clientWorkflowResult = await runClientWorkflow({
        dealIds: dealIdsToSync,
        secrets,
      });

      logInfo("Client workflow completed", {
        processedCount: clientWorkflowResult?.processedCount ?? 0,
        successCount: clientWorkflowResult?.successCount ?? 0,
        noopCount: clientWorkflowResult?.noopCount ?? 0,
        errorCount: clientWorkflowResult?.errorCount ?? 0,
      });
    } else {
      logInfo("Client workflow skipped", {
        reason: "no_deal_ids",
      });
    }

    if (btRbtRecordIdsToSync.length > 0) {
      rtRbtWorkflowResult = await runRtRbtWorkflow({
        recordIds: btRbtRecordIdsToSync,
        secrets,
      });

      logInfo("RT/RBT workflow completed", {
        processedCount: rtRbtWorkflowResult?.processedCount ?? 0,
        successCount: rtRbtWorkflowResult?.successCount ?? 0,
        noopCount: rtRbtWorkflowResult?.noopCount ?? 0,
        blockedCount: rtRbtWorkflowResult?.blockedCount ?? 0,
        errorCount: rtRbtWorkflowResult?.errorCount ?? 0,
      });
    } else {
      logInfo("RT/RBT workflow skipped", {
        reason: "no_record_ids",
      });
    }

    if (bcbaRecordIdsToSync.length > 0) {
      bcbaWorkflowResult = await runBcbaWorkflow({
        recordIds: bcbaRecordIdsToSync,
        secrets,
      });

      logInfo("BCBA workflow completed", {
        processedCount: bcbaWorkflowResult?.processedCount ?? 0,
        successCount: bcbaWorkflowResult?.successCount ?? 0,
        noopCount: bcbaWorkflowResult?.noopCount ?? 0,
        blockedCount: bcbaWorkflowResult?.blockedCount ?? 0,
        errorCount: bcbaWorkflowResult?.errorCount ?? 0,
      });
    } else {
      logInfo("BCBA workflow skipped", {
        reason: "no_record_ids",
      });
    }

    return {
      statusCode: 200,
      body: JSON.stringify({
        message: "Combined poller + workflow success",
        secrets: true,
        hubspotAuth: true,
        crAuth: true,
        secretId: secrets.secretId,
        keysPresent,
        hubspot: {
          portalId: hubspot.portalId,
          accountType: hubspot.accountType,
        },
        cr: {
          tokenType: cr.tokenType,
          expiresIn: cr.expiresIn,
        },
        pollerResult,
        clientWorkflowResult,
        rtRbtWorkflowResult,
        bcbaWorkflowResult,
      }),
    };
  } catch (error) {
    const meta = toErrorMeta(error);

    logError("Combined poller + workflow failed", meta);

    return {
      statusCode: 500,
      body: JSON.stringify({
        message: "Combined poller + workflow failed",
        ...meta,
      }),
    };
  }
};