import fs from 'fs';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../../server/db/mongo.js';

const SYSTEM_MONGOD_CANDIDATES = [
  process.env.MONGOD_PATH,
  'C:\\Program Files\\MongoDB\\Server\\8.3\\bin\\mongod.exe',
  'C:\\Program Files\\MongoDB\\Server\\8.0\\bin\\mongod.exe',
  'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongod.exe'
].filter(Boolean);

function detectSystemMongodBinary() {
  for (const candidate of SYSTEM_MONGOD_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Starts an isolated mongodb-memory-server instance and connects Mongoose to it.
 * Uses an installed system mongod binary when present (fast, offline-safe) and
 * falls back to mongodb-memory-server's managed binary otherwise.
 */
export async function startMongoMemoryTestDB() {
  const systemBinary = detectSystemMongodBinary();
  let mongod;
  try {
    mongod = await MongoMemoryServer.create(
      systemBinary ? { binary: { systemBinary } } : undefined
    );
  } catch (err) {
    throw new Error(
      `Failed to start mongodb-memory-server (${err?.message || 'unknown error'}). ` +
        'Ensure local mongod is available or network access allows mongodb-memory-server binary download.'
    );
  }

  const uri = mongod.getUri('chatbot2_vitest');
  await connectDB({
    uri,
    startupPolicy: 'fail-fast',
    serverSelectionTimeoutMS: 5000
  });

  return {
    uri,
    mongod,
    async clearCollections() {
      const collections = mongoose.connection.collections || {};
      const ops = Object.values(collections).map((col) => col.deleteMany({}));
      await Promise.all(ops);
    },
    async stop() {
      await disconnectDB();
      if (mongod) {
        await mongod.stop();
      }
    }
  };
}
