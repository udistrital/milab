//ConfigurCIÓN variables de entorno

require('dotenv').config();

const { resolveSgaDebtorsServiceName } = require('./sga-services');

const envName = (process.env.NODE_ENV || '').toLowerCase();
const rawDbSecretEnabled = (process.env.DB_SECRET_ENABLED || '').toLowerCase();
const rawSgaReceiptBlockEnabled = (process.env.SGA_RECEIPT_BLOCK_ENABLED || '')
  .trim()
  .toLowerCase();
const dbSecretEnabledDefault = envName === 'production';
const dbSecretEnabled =
  rawDbSecretEnabled === ''
    ? dbSecretEnabledDefault
    : ['1', 'true', 'yes', 'on'].includes(rawDbSecretEnabled);
const sgaReceiptBlockEnabled =
  rawSgaReceiptBlockEnabled === ''
    ? resolveSgaDebtorsServiceName(envName) !== 'servicios_academicos_produccion'
    : ['1', 'true', 'yes', 'on'].includes(rawSgaReceiptBlockEnabled);

const config = {
  env: process.env.NODE_ENV,
  port: process.env.PORT,
  dbUser: process.env.DB_USER,
  dbPassword: process.env.DB_PASSWORD,
  dbName: process.env.DB_NAME,
  dbHost: process.env.DB_HOST,
  dbPort: process.env.DB_PORT,
  options: `-c search_path=${process.env.DB_SCHEMA}`,
  dbSecretEnabled,
  dbSecretIdEnvVar: process.env.DB_SECRET_ID_ENV_VAR || 'DB_AWS_SECRET_ID',
  dbSecretRegionEnvVar: process.env.DB_SECRET_REGION_ENV_VAR || 'AWS_REGION',
  dbSecretUserKey: process.env.DB_SECRET_USER_KEY || 'user',
  dbSecretPasswordKey: process.env.DB_SECRET_PASSWORD_KEY || 'password',
  oatiClientId: process.env.OATI_CLIENT_ID,
  oatiSecret: process.env.OATI_SECRET,
  oatiBaseUrl: process.env.OATI_BASE_URL || 'https://busservicios.intranetoas.udistrital.edu.co',
  oatiTokenUrl:
    process.env.OATI_TOKEN_URL || 'https://busservicios.intranetoas.udistrital.edu.co/oauth2/token',
  oatiRejectUnauthorized: process.env.OATI_REJECT_UNAUTHORIZED === 'true',
  oatiTokenTimeoutMs: Number(process.env.OATI_TIMEOUT_MS ?? 15000),
  oatiRequestTimeoutMs: Number(process.env.OATI_TIMEOUT_MS ?? 20000),
  oatiMaxRetries: Number(process.env.OATI_MAX_RETRIES ?? 3),
  oatiPublicBaseUrl:
    process.env.OATI_PUBLIC_BASE_URL || 'https://autenticacion.portaloas.udistrital.edu.co',
  oatiUsePublic: envName === 'dev',
  oatiDebtorsServiceName: resolveSgaDebtorsServiceName(envName),
  sgaReceiptBlockEnabled,
  edxCertApiUrl: process.env.EDX_CERT_API_URL || 'http://localhost:4000',
  edxCertTimeoutMs: Number(process.env.EDX_CERT_TIMEOUT_MS || 5000),
  edxCertUseMock: process.env.EDX_CERT_USE_MOCK !== 'false',
};

module.exports = { config };
