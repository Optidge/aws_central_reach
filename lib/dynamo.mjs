import {
    DynamoDBClient,
    GetItemCommand,
    PutItemCommand,
    DeleteItemCommand,
  } from "@aws-sdk/client-dynamodb";
  
  const dynamo = new DynamoDBClient({});
  
  export const STATE_TABLE_NAME =
    process.env.STATE_TABLE_NAME || "ucr-hs-cr-sync-state-test";
  
  export const STATE_TTL_ATTR =
    process.env.STATE_TTL_ATTR || "expiresAt";
  
  export const DEFAULT_LEASE_TTL_SECONDS = Number(
    process.env.LEASE_TTL_SECONDS || "120"
  );
  
  export const DEFAULT_DEDUPE_TTL_SECONDS = Number(
    process.env.DEDUPE_TTL_SECONDS || "1800"
  );
  
  export const DEFAULT_FAIL_TTL_SECONDS = Number(
    process.env.FAIL_TTL_SECONDS || "900"
  );
  
  export const DEFAULT_SUCCESS_TTL_SECONDS = Number(
    process.env.SUCCESS_TTL_SECONDS || "86400"
  );
  
  export const CR_ACCESS_TOKEN_CACHE_KEY = "cr:access_token";
  
  /**
   * -----------------------------
   * Basic time helpers
   * -----------------------------
   */
  
  export function nowIso() {
    return new Date().toISOString();
  }
  
  export function nowEpochSeconds() {
    return Math.floor(Date.now() / 1000);
  }
  
  export function toTtlEpochSeconds(ttlSeconds) {
    return nowEpochSeconds() + Number(ttlSeconds || 0);
  }
  
  /**
   * -----------------------------
   * Dynamo key builders
   * -----------------------------
   */
  
  export function buildLeasePk(lockName) {
    return `LEASE#${String(lockName)}`;
  }
  
  export function buildDedupePk(moduleName, recordId, hsLastModifiedDate) {
    return `DEDUPE#${String(moduleName)}#${String(recordId)}#${String(
      hsLastModifiedDate
    )}`;
  }
  
  export function buildCachePk(cacheKey) {
    return `CACHE#${String(cacheKey)}`;
  }
  
  export function buildSuccessPk(moduleName, recordId) {
    return `SUCCESS#${String(moduleName)}#${String(recordId)}`;
  }
  
  export function buildFailPk(moduleName, recordId) {
    return `FAIL#${String(moduleName)}#${String(recordId)}`;
  }
  
  /**
   * -----------------------------
   * Low-level marshalling helpers
   * Avoids needing lib-dynamodb.
   * -----------------------------
   */
  
  function toAttributeValue(value) {
    if (value === undefined) return undefined;
    if (value === null) return { NULL: true };
  
    if (typeof value === "string") {
      if (value.length === 0) return undefined;
      return { S: value };
    }
  
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new Error(`Cannot marshal non-finite number: ${value}`);
      }
      return { N: String(value) };
    }
  
    if (typeof value === "boolean") {
      return { BOOL: value };
    }
  
    if (value instanceof Date) {
      return { S: value.toISOString() };
    }
  
    if (Array.isArray(value)) {
      return {
        L: value
          .map((item) => toAttributeValue(item))
          .filter((item) => item !== undefined),
      };
    }
  
    if (typeof value === "object") {
      const marshalled = {};
      for (const [key, nestedValue] of Object.entries(value)) {
        const attr = toAttributeValue(nestedValue);
        if (attr !== undefined) {
          marshalled[key] = attr;
        }
      }
      return { M: marshalled };
    }
  
    throw new Error(`Unsupported DynamoDB value type: ${typeof value}`);
  }
  
  function marshalItem(input) {
    const out = {};
    for (const [key, value] of Object.entries(input || {})) {
      const attr = toAttributeValue(value);
      if (attr !== undefined) {
        out[key] = attr;
      }
    }
    return out;
  }
  
  function marshalExpressionValues(input) {
    const out = {};
    for (const [key, value] of Object.entries(input || {})) {
      const attr = toAttributeValue(value);
      if (attr !== undefined) {
        out[key] = attr;
      }
    }
    return out;
  }
  
  function fromAttributeValue(attr) {
    if (!attr) return undefined;
    if ("S" in attr) return attr.S;
    if ("N" in attr) return Number(attr.N);
    if ("BOOL" in attr) return attr.BOOL;
    if ("NULL" in attr) return null;
  
    if ("L" in attr) {
      return attr.L.map((item) => fromAttributeValue(item));
    }
  
    if ("M" in attr) {
      const out = {};
      for (const [key, value] of Object.entries(attr.M)) {
        out[key] = fromAttributeValue(value);
      }
      return out;
    }
  
    return undefined;
  }
  
  function unmarshalItem(item) {
    if (!item) return null;
    const out = {};
    for (const [key, value] of Object.entries(item)) {
      out[key] = fromAttributeValue(value);
    }
    return out;
  }
  
  function isConditionalCheckFailed(error) {
    return (
      error?.name === "ConditionalCheckFailedException" ||
      error?.Code === "ConditionalCheckFailedException"
    );
  }
  
  function getTableName() {
    if (!STATE_TABLE_NAME) {
      throw new Error("Missing STATE_TABLE_NAME");
    }
    return STATE_TABLE_NAME;
  }
  
  /**
   * -----------------------------
   * Generic CRUD helpers
   * -----------------------------
   */
  
  export async function getStateItem(pk) {
    const response = await dynamo.send(
      new GetItemCommand({
        TableName: getTableName(),
        Key: marshalItem({ pk }),
      })
    );
  
    return unmarshalItem(response.Item);
  }
  
  export async function hasStateItem(pk) {
    const item = await getStateItem(pk);
    return Boolean(item);
  }
  
  export async function putStateItem(
    item,
    {
      conditionExpression,
      expressionAttributeNames,
      expressionAttributeValues,
    } = {}
  ) {
    const input = {
      TableName: getTableName(),
      Item: marshalItem(item),
    };
  
    if (conditionExpression) {
      input.ConditionExpression = conditionExpression;
    }
  
    if (expressionAttributeNames) {
      input.ExpressionAttributeNames = expressionAttributeNames;
    }
  
    if (expressionAttributeValues) {
      input.ExpressionAttributeValues =
        marshalExpressionValues(expressionAttributeValues);
    }
  
    await dynamo.send(new PutItemCommand(input));
    return item;
  }
  
  export async function deleteStateItem(pk) {
    await dynamo.send(
      new DeleteItemCommand({
        TableName: getTableName(),
        Key: marshalItem({ pk }),
      })
    );
  }
  
  export async function clearStateItem(pk) {
    return deleteStateItem(pk);
  }
  
  /**
   * -----------------------------
   * Lease / lock helpers
   * -----------------------------
   */
  
  export async function acquireLease(
    lockName,
    { ttlSeconds = DEFAULT_LEASE_TTL_SECONDS, owner = "lambda", extra = {} } = {}
  ) {
    const pk = buildLeasePk(lockName);
    const expiresAt = toTtlEpochSeconds(ttlSeconds);
  
    const item = {
      pk,
      type: "LEASE",
      lockName: String(lockName),
      owner,
      createdAt: nowIso(),
      [STATE_TTL_ATTR]: expiresAt,
      ...extra,
    };
  
    try {
      await putStateItem(item, {
        conditionExpression:
          "attribute_not_exists(pk) OR #ttl < :nowEpoch",
        expressionAttributeNames: {
          "#ttl": STATE_TTL_ATTR,
        },
        expressionAttributeValues: {
          ":nowEpoch": nowEpochSeconds(),
        },
      });
  
      return {
        acquired: true,
        pk,
        expiresAt,
      };
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        return {
          acquired: false,
          pk,
        };
      }
      throw error;
    }
  }
  
  export async function releaseLease(lockName) {
    const pk = buildLeasePk(lockName);
    await deleteStateItem(pk);
    return { released: true, pk };
  }
  
  export async function withLease(lockName, fn, options = {}) {
    const lease = await acquireLease(lockName, options);
  
    if (!lease.acquired) {
      return {
        acquired: false,
        skipped: true,
        reason: "lock_exists",
        pk: lease.pk,
      };
    }
  
    try {
      const result = await fn();
      return {
        acquired: true,
        result,
      };
    } finally {
      await releaseLease(lockName);
    }
  }
  
  /**
   * -----------------------------
   * Dedupe helpers
   * -----------------------------
   */
  
  export async function hasDedupeKey(moduleName, recordId, hsLastModifiedDate) {
    const pk = buildDedupePk(moduleName, recordId, hsLastModifiedDate);
    return hasStateItem(pk);
  }
  
  export async function putDedupeKey(
    moduleName,
    recordId,
    hsLastModifiedDate,
    { ttlSeconds = DEFAULT_DEDUPE_TTL_SECONDS, extra = {} } = {}
  ) {
    const pk = buildDedupePk(moduleName, recordId, hsLastModifiedDate);
  
    const item = {
      pk,
      type: "DEDUPE",
      module: String(moduleName),
      recordId: String(recordId),
      hsLastModifiedDate: String(hsLastModifiedDate),
      queuedAt: nowIso(),
      [STATE_TTL_ATTR]: toTtlEpochSeconds(ttlSeconds),
      ...extra,
    };
  
    await putStateItem(item);
    return item;
  }
  
  export async function deleteDedupeKey(
    moduleName,
    recordId,
    hsLastModifiedDate
  ) {
    const pk = buildDedupePk(moduleName, recordId, hsLastModifiedDate);
    await deleteStateItem(pk);
    return { deleted: true, pk };
  }
  
  /**
   * -----------------------------
   * Generic cache helpers
   * -----------------------------
   */
  
  export async function getCachedValue(cacheKey) {
    const pk = buildCachePk(cacheKey);
    return getStateItem(pk);
  }
  
  export async function setCachedValue(
    cacheKey,
    value,
    { ttlSeconds, extra = {} } = {}
  ) {
    const pk = buildCachePk(cacheKey);
  
    const item = {
      pk,
      type: "CACHE",
      cacheKey: String(cacheKey),
      updatedAt: nowIso(),
      ...extra,
    };
  
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      Object.assign(item, value);
    } else {
      item.value = value;
    }
  
    if (ttlSeconds != null) {
      item[STATE_TTL_ATTR] = toTtlEpochSeconds(ttlSeconds);
    }
  
    await putStateItem(item);
    return item;
  }
  
  export async function deleteCachedValue(cacheKey) {
    const pk = buildCachePk(cacheKey);
    await deleteStateItem(pk);
    return { deleted: true, pk };
  }
  
  /**
   * -----------------------------
   * CentralReach token cache helpers
   * -----------------------------
   */
  
  export async function getCrTokenCache({ minValidityMs = 60000 } = {}) {
    const cached = await getCachedValue(CR_ACCESS_TOKEN_CACHE_KEY);
  
    if (!cached?.token) {
      return null;
    }
  
    const tokenExpiresAtMs = Number(cached.tokenExpiresAtMs || 0);
    if (!tokenExpiresAtMs) {
      return null;
    }
  
    if (tokenExpiresAtMs - Date.now() <= minValidityMs) {
      return null;
    }
  
    return {
      token: cached.token,
      tokenExpiresAtMs,
    };
  }
  
  export async function setCrTokenCache(
    token,
    { expiresInSeconds = 3600 } = {}
  ) {
    const tokenExpiresAtMs = Date.now() + Number(expiresInSeconds) * 1000;
  
    const ttlSeconds = Math.max(Number(expiresInSeconds) - 60, 60);
  
    return setCachedValue(
      CR_ACCESS_TOKEN_CACHE_KEY,
      {
        token,
        tokenExpiresAtMs,
      },
      {
        ttlSeconds,
      }
    );
  }
  
  export async function clearCrTokenCache() {
    return deleteCachedValue(CR_ACCESS_TOKEN_CACHE_KEY);
  }
  
  /**
   * -----------------------------
   * Success / fail state helpers
   * -----------------------------
   */
  
  export async function putSuccessState(
    moduleName,
    recordId,
    {
      status = "success",
      ttlSeconds = DEFAULT_SUCCESS_TTL_SECONDS,
      extra = {},
    } = {}
  ) {
    const pk = buildSuccessPk(moduleName, recordId);
  
    const item = {
      pk,
      type: "SUCCESS",
      module: String(moduleName),
      recordId: String(recordId),
      status,
      updatedAt: nowIso(),
      [STATE_TTL_ATTR]: toTtlEpochSeconds(ttlSeconds),
      ...extra,
    };
  
    await putStateItem(item);
    return item;
  }
  
  export async function getSuccessState(moduleName, recordId) {
    const pk = buildSuccessPk(moduleName, recordId);
    return getStateItem(pk);
  }
  
  export async function clearSuccessState(moduleName, recordId) {
    const pk = buildSuccessPk(moduleName, recordId);
    await deleteStateItem(pk);
    return { deleted: true, pk };
  }
  
  export async function putFailState(
    moduleName,
    recordId,
    {
      status = "error",
      message = null,
      ttlSeconds = DEFAULT_FAIL_TTL_SECONDS,
      extra = {},
    } = {}
  ) {
    const pk = buildFailPk(moduleName, recordId);
  
    const item = {
      pk,
      type: "FAIL",
      module: String(moduleName),
      recordId: String(recordId),
      status,
      message: message ? String(message).slice(0, 500) : undefined,
      updatedAt: nowIso(),
      [STATE_TTL_ATTR]: toTtlEpochSeconds(ttlSeconds),
      ...extra,
    };
  
    await putStateItem(item);
    return item;
  }
  
  export async function getFailState(moduleName, recordId) {
    const pk = buildFailPk(moduleName, recordId);
    return getStateItem(pk);
  }
  
  export async function clearFailState(moduleName, recordId) {
    const pk = buildFailPk(moduleName, recordId);
    await deleteStateItem(pk);
    return { deleted: true, pk };
  }



  