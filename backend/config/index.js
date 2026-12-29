require('dotenv').config();

// ========================================
// Configuration
// ========================================

const config = {
  port: parseInt(process.env.PORT, 10) || 3000,
  nodeEnv: process.env.NODE_ENV || 'development',

  maxDownloadSizeMB: parseInt(process.env.MAX_DOWNLOAD_SIZE_MB || '50', 10),
  maxUploadSizeMB: parseInt(process.env.MAX_UPLOAD_SIZE_MB || '20', 10),

  rateLimit: {
    enabled: (process.env.ENABLE_RATE_LIMIT || 'true').toLowerCase() === 'true',
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10),
    max: parseInt(process.env.RATE_LIMIT_MAX || '120', 10),
  },

  maxInflightRequests: parseInt(process.env.MAX_INFLIGHT_REQUESTS || '100', 10),

  // Egress cost control. Download bytes are counted per client IP (hourly) and
  // across all clients (daily). A limit of 0 disables that check.
  transferBudget: {
    perIpBytes: Math.round(parseFloat(process.env.TRANSFER_BUDGET_MB_PER_HOUR || '2048') * 1024 * 1024),
    perIpWindowMs: parseInt(process.env.TRANSFER_BUDGET_WINDOW_MS || '3600000', 10),
    globalBytes: Math.round(parseFloat(process.env.TRANSFER_BUDGET_GB_PER_DAY || '5') * 1024 * 1024 * 1024),
    globalWindowMs: 86400000,
  },

  // A streaming download is closed after this many seconds. Real tests last at most ~22 s.
  maxStreamSeconds: parseFloat(process.env.MAX_STREAM_SECONDS || '30'),

  corsOrigin: process.env.CORS_ORIGIN || '*',

  logLevel: process.env.LOG_LEVEL || 'info',

  metrics: {
    enabled: (process.env.ENABLE_METRICS || 'true').toLowerCase() === 'true',
  },

  serverLocation: process.env.SERVER_LOCATION || 'EU WEST (Amsterdam, Netherlands)',
};

// ========================================
// Validation
// ========================================
const validateConfig = (cfg) => {
  const errors = [];

  if (cfg.port < 1 || cfg.port > 65535) {
    errors.push(`Invalid PORT: ${cfg.port}. Must be between 1 and 65535.`);
  }

  if (cfg.maxDownloadSizeMB < 1 || cfg.maxDownloadSizeMB > 1000) {
    errors.push(`Invalid MAX_DOWNLOAD_SIZE_MB: ${cfg.maxDownloadSizeMB}. Must be between 1 and 1000.`);
  }

  if (cfg.maxUploadSizeMB < 1 || cfg.maxUploadSizeMB > 1000) {
    errors.push(`Invalid MAX_UPLOAD_SIZE_MB: ${cfg.maxUploadSizeMB}. Must be between 1 and 1000.`);
  }

  if (cfg.rateLimit.windowMs < 1000) {
    errors.push(`Invalid RATE_LIMIT_WINDOW_MS: ${cfg.rateLimit.windowMs}. Must be at least 1000.`);
  }

  if (cfg.rateLimit.max < 1) {
    errors.push(`Invalid RATE_LIMIT_MAX: ${cfg.rateLimit.max}. Must be at least 1.`);
  }

  if (cfg.maxInflightRequests < 1) {
    errors.push(`Invalid MAX_INFLIGHT_REQUESTS: ${cfg.maxInflightRequests}. Must be at least 1.`);
  }

  if (!(cfg.transferBudget.perIpBytes >= 0)) {
    errors.push('Invalid TRANSFER_BUDGET_MB_PER_HOUR. Must be 0 (off) or a positive number.');
  }

  if (!(cfg.transferBudget.globalBytes >= 0)) {
    errors.push('Invalid TRANSFER_BUDGET_GB_PER_DAY. Must be 0 (off) or a positive number.');
  }

  if (!(cfg.transferBudget.perIpWindowMs >= 1000)) {
    errors.push('Invalid TRANSFER_BUDGET_WINDOW_MS. Must be at least 1000.');
  }

  if (!(cfg.maxStreamSeconds >= 1)) {
    errors.push('Invalid MAX_STREAM_SECONDS. Must be at least 1.');
  }

  if (errors.length > 0) {
    throw new Error(`Configuration validation failed:\n${errors.join('\n')}`);
  }
};

validateConfig(config);

module.exports = config;
