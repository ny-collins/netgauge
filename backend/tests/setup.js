// Runs before every test file: quiet logs, and never development behaviour.
process.env.LOG_LEVEL = 'silent';
process.env.NODE_ENV = 'test';
