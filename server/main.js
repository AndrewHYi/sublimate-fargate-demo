import { S3Client } from '@aws-sdk/client-s3';
import { proofServer, settings } from './http.js';
import { sessions } from './sessions.js';
import { uploadRoutes } from './uploads.js';

const config = settings('sublimate', 3001);
const s3 = new S3Client({ region: config.region, maxAttempts: 1, requestChecksumCalculation: 'WHEN_REQUIRED' });
const route = uploadRoutes({ s3, config, sessions: sessions(s3, config) });
proofServer({ ...config, scenarios: ['success', 'cancel'], route }).listen(config.port, '0.0.0.0');
