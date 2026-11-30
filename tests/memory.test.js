import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../server/config/index.js';
import { connectDB, disconnectDB, isMongoConnected } from '../server/db/mongo.js';
import {
  extractMemoriesFromPrompt,
  getUserMemories,
  clearUserMemories
} from '../server/services/memoryService.js';

describe('Memory Extraction Characterization Tests (memoryService.js)', () => {
  before(async () => {
    if (!isMongoConnected()) {
      await connectDB({ uri: config.mongoUri, startupPolicy: 'fail-fast' });
    }
  });

  after(async () => {
    await disconnectDB();
  });
  it('extracts identity name from "My name is Alex."', async () => {
    const userId = 'mem-test-1';
    await clearUserMemories(userId);
    const saved = await extractMemoriesFromPrompt('My name is Alex.', userId);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].key, 'name');
    assert.equal(saved[0].value, 'Alex');
    assert.equal(saved[0].category, 'identity');

    const stored = await getUserMemories(userId);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].value, 'Alex');
  });

  it('documents current limitation: "I study computer science." extracts no memories', async () => {
    const userId = 'mem-test-2';
    await clearUserMemories(userId);
    const saved = await extractMemoriesFromPrompt('I study computer science.', userId);
    assert.equal(saved.length, 0);
  });

  it('documents known baseline bug (F-04): "I am tired today." falsely extracts name="tired today"', async () => {
    const userId = 'mem-test-3';
    await clearUserMemories(userId);
    const saved = await extractMemoriesFromPrompt('I am tired today.', userId);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].key, 'name');
    assert.equal(saved[0].value, 'tired today');
    assert.equal(saved[0].category, 'identity');
  });

  it('documents British vs US spelling: "favourite" misses favorite regex (captured by generic fallback), "favorite" matches preference', async () => {
    const userIdUk = 'mem-test-4-uk';
    await clearUserMemories(userIdUk);
    const savedUk = await extractMemoriesFromPrompt('My favourite programming language is Python.', userIdUk);
    // Current behavior: generic "my <prop> is <val>" captures it as category 'fact' with key 'favourite_programming_language'
    assert.equal(savedUk.length, 1);
    assert.equal(savedUk[0].key, 'favourite_programming_language');
    assert.equal(savedUk[0].value, 'Python');
    assert.equal(savedUk[0].category, 'fact');

    const userIdUs = 'mem-test-4-us';
    await clearUserMemories(userIdUs);
    const savedUs = await extractMemoriesFromPrompt('My favorite programming language is Python.', userIdUs);
    assert.equal(savedUs.length, 1);
    assert.equal(savedUs[0].key, 'favorite_programming_language');
    assert.equal(savedUs[0].value, 'Python');
    assert.equal(savedUs[0].category, 'preference');
  });

  it('extracts no memories from plain code prompt "Here is my code: ..."', async () => {
    const userId = 'mem-test-5';
    await clearUserMemories(userId);
    const saved = await extractMemoriesFromPrompt('Here is my code: function add(a, b) { return a + b; }', userId);
    assert.equal(saved.length, 0);
  });
});
