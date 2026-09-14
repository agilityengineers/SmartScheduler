import * as dotenv from 'dotenv';
import { resolve } from 'path';
import { existsSync } from 'fs';

// Load environment variables from .env file
function loadEnv() {
  const envPath = resolve(process.cwd(), '.env');
  // Capture presence before dotenv runs so production logs identify the source,
  // without logging credentials or the contents of the environment file.
  const googleKeys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] as const;
  const injectedGoogleKeys = new Set(
    googleKeys.filter(key => process.env[key] !== undefined)
  );
  
  if (existsSync(envPath)) {
    const result = dotenv.config({ path: envPath });
    
    if (result.error) {
      console.error('Error loading .env file:', result.error);
    } else {
      console.log('✅ Environment variables loaded from .env file');
    }
  } else {
    console.warn('⚠️ No .env file found, using default environment variables');
  }

  console.log('[Google OAuth config diagnostic v1]');
  for (const key of googleKeys) {
    const source = injectedGoogleKeys.has(key)
      ? 'runtime environment (before dotenv)'
      : process.env[key] !== undefined ? '.env fallback' : 'missing';
    console.log(`[Google OAuth config] ${key}: source=${source}; nonEmpty=${Boolean(process.env[key]?.trim())}`);
  }
  const expectedGoogleClientId =
    '153516560694-77bcj1j879t3u39vdr68vg457coe1end.apps.googleusercontent.com';
  console.log(`[Google OAuth config] clientIdMatchesExpected=${process.env.GOOGLE_CLIENT_ID === expectedGoogleClientId}`);
  
  // Log important environment variables (without sensitive values)
  console.log('Environment:');
  console.log(`- NODE_ENV: ${process.env.NODE_ENV || 'development'}`);
  console.log(`- USE_POSTGRES: ${process.env.USE_POSTGRES || 'false'}`);
  
  // Check for required environment variables
  checkRequiredEnvVars();
}

// Check if all required environment variables are set
function checkRequiredEnvVars() {
  const requiredVars = [];
  const missingVars = [];
  
  // If using PostgreSQL, we need DATABASE_URL
  if (process.env.USE_POSTGRES === 'true' || process.env.NODE_ENV === 'production') {
    requiredVars.push('DATABASE_URL');
  }
  
  // Check for SESSION_SECRET in production
  if (process.env.NODE_ENV === 'production') {
    requiredVars.push('SESSION_SECRET');
  }
  
  // Check which variables are missing
  for (const varName of requiredVars) {
    if (!process.env[varName]) {
      missingVars.push(varName);
    }
  }
  
  // Log warning if any required variables are missing
  if (missingVars.length > 0) {
    console.error(`⚠️ Missing required environment variables: ${missingVars.join(', ')}`);
  } else if (process.env.NODE_ENV === 'production') {
    console.log('✅ All required environment variables are set for production');
  }
  
  // Session security warning
  if (process.env.NODE_ENV === 'production' && process.env.SESSION_SECRET === 'smart-scheduler-session-secret') {
    console.warn('⚠️ WARNING: Using default SESSION_SECRET in production is not secure');
    console.warn('   Please set a unique, random SESSION_SECRET environment variable');
  }
}

// Execute the loadEnv function
loadEnv();