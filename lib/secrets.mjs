import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const secretsClient = new SecretsManagerClient({});

function safeString(value, max = 500) {
  if (value == null) return null;
  const str = typeof value === "string" ? value : JSON.stringify(value);
  return str.length > max ? `${str.slice(0, max)}...(truncated)` : str;
}

function toErrorMeta(error) {
  return {
    errorName: error?.name || "Error",
    errorMessage: safeString(error?.message, 900),
    errorStack: safeString(error?.stack, 1200),
  };
}

function validateSecrets(secret) {
  const requiredKeys = [
    "CR_CLIENT_ID",
    "CR_CLIENT_SECRET",
    "CR_API_KEY",
    "HUBSPOT_PRIVATE_APP_TOKEN",
  ];

  const missingKeys = requiredKeys.filter((key) => {
    const value = secret?.[key];
    return value == null || String(value).trim() === "";
  });

  if (missingKeys.length) {
    const error = new Error(
      `Secrets validation failed. Missing required keys: ${missingKeys.join(", ")}`
    );
    error.missingKeys = missingKeys;
    throw error;
  }

  return {
    CR_CLIENT_ID: String(secret.CR_CLIENT_ID).trim(),
    CR_CLIENT_SECRET: String(secret.CR_CLIENT_SECRET).trim(),
    CR_API_KEY: String(secret.CR_API_KEY).trim(),
    HUBSPOT_PRIVATE_APP_TOKEN: String(secret.HUBSPOT_PRIVATE_APP_TOKEN).trim(),
  };
}

export function getSecretArnOrName() {
  const secretName = process.env.SECRET_NAME;

  if (!secretName || !String(secretName).trim()) {
    throw new Error("Missing SECRET_NAME environment variable");
  }

  return String(secretName).trim();
}

export async function getRawSecretValue(secretId = getSecretArnOrName()) {
  const response = await secretsClient.send(
    new GetSecretValueCommand({
      SecretId: secretId,
    })
  );

  if (!response?.SecretString) {
    throw new Error("Secrets Manager returned an empty SecretString");
  }

  return {
    secretId,
    secretString: response.SecretString,
    versionId: response.VersionId || null,
    arn: response.ARN || null,
    name: response.Name || null,
  };
}

export async function getSecrets() {
  try {
    const { secretId, secretString, versionId, arn, name } =
      await getRawSecretValue();

    let parsed;
    try {
      parsed = JSON.parse(secretString);
    } catch (error) {
      throw new Error(
        `SecretString is not valid JSON for secret ${secretId}: ${error.message}`
      );
    }

    const validated = validateSecrets(parsed);

    return {
      secretId,
      secretArn: arn,
      secretName: name,
      secretVersionId: versionId,
      ...validated,
    };
  } catch (error) {
    const meta = toErrorMeta(error);

    console.error(
      JSON.stringify({
        level: "error",
        timestamp: new Date().toISOString(),
        message: "Failed to load secrets from Secrets Manager",
        secretId: process.env.SECRET_NAME || null,
        ...meta,
      })
    );

    throw error;
  }
}

export async function testSecrets() {
  const secrets = await getSecrets();

  return {
    loaded: true,
    secretId: secrets.secretId,
    secretArn: secrets.secretArn || null,
    secretName: secrets.secretName || null,
    keysPresent: {
      CR_CLIENT_ID: Boolean(secrets.CR_CLIENT_ID),
      CR_CLIENT_SECRET: Boolean(secrets.CR_CLIENT_SECRET),
      CR_API_KEY: Boolean(secrets.CR_API_KEY),
      HUBSPOT_PRIVATE_APP_TOKEN: Boolean(secrets.HUBSPOT_PRIVATE_APP_TOKEN),
    },
  };
}