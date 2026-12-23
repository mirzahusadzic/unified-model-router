import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { catalogFiles } from '../scripts/catalog-files.mjs';
import {
  applyOpenRouterPrompts,
  namesRouterModel,
  readPrompts,
  suffixField,
  usesOpenRouterPrompts,
} from '../scripts/openrouter-prompts.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const readEntry = name => JSON.parse(readFileSync(join(root, 'catalog', name), 'utf8'));
const prompts = readPrompts(
  join(root, 'prompts', 'openrouter-instructions.md'),
  join(root, 'prompts', 'openrouter-persistent.md'),
);
const normalize = value => value.replace(/\r\n/g, '\n');
const muse = readEntry('meta/muse-ember.json');
const museStandard = readEntry('meta/muse-standard.json');
const deepseek = readEntry('deepseek/deepseek.json');
const ultraSpark = readEntry('deepseek/ultra-spark.json');
const ultraSparkPrivate = readEntry('deepseek/ultra-spark-private.json');

test('checked-in OpenRouter entries carry the rendered maintained prompts', () => {
  let checked = 0;
  for (const name of catalogFiles(join(root, 'catalog'))) {
    const value = readEntry(name);
    for (const entry of Array.isArray(value) ? value : [value]) {
      assert.equal(typeof entry.slug, 'string', `${name}: missing model slug`);
      if (!usesOpenRouterPrompts(entry.slug)) continue;
      const expected = applyOpenRouterPrompts(entry, prompts);
      const stale = `${name}: run node scripts/render-openrouter-entries.mjs`;
      assert.equal(normalize(entry.base_instructions), normalize(expected.base_instructions), stale);
      assert.equal(
        normalize(entry.model_messages.instructions_template),
        normalize(expected.model_messages.instructions_template),
        stale,
      );
      assert.equal(
        normalize(entry.model_messages.persistent_instructions),
        normalize(expected.model_messages.persistent_instructions),
        stale,
      );
      checked += 1;
    }
  }
  assert.equal(checked, 17);
});

test('OpenRouter prompts never mention Codex tools that OpenRouter threads lack', () => {
  // The verifier pins installed prompts to these entries, so checking them here covers installations too.
  for (const name of catalogFiles(join(root, 'catalog'))) {
    const value = readEntry(name);
    for (const entry of (Array.isArray(value) ? value : [value]).filter(item => usesOpenRouterPrompts(item.slug))) {
      for (const text of [
        entry.base_instructions,
        entry.model_messages?.instructions_template,
        entry.model_messages?.persistent_instructions,
      ]) {
        assert.doesNotMatch(
          text ?? '',
          /update_plan|send_user_message_async|clock\.sleep|update_up_next/,
          `${name}: ${entry.slug}`,
        );
      }
    }
  }
});

test('Muse Ember 1.1 catalog entry matches the OpenRouter model capabilities', () => {
  assert.equal(muse.slug, 'openrouter/meta/muse-ember-1.1');
  assert.equal(muse.display_name, 'Muse Ember 1.1');
  assert.equal(muse.context_window, 1048576);
  assert.equal(muse.max_context_window, 1048576);
  assert.equal(muse.effective_context_window_percent, 95);
  // Reasoning is mandatory upstream, so `none` must not be offered.
  assert.deepEqual(
    muse.supported_reasoning_levels.map(level => level.effort),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );
  assert.equal(muse.default_reasoning_level, 'medium');
  assert.equal(muse.supports_parallel_tool_calls, false);
  assert.equal(
    muse.description,
    'Meta Muse Ember 1.1 through OpenRouter, a lightweight model for coding subtasks and agent chores, on an endpoint that does not train on prompts or completions',
  );
  assert.match(deepseek.description, /DeepSeek's own endpoint may train on prompts and completions/);
});

test('a retired model names only catalog models as its replacement, and left the catalog', async () => {
  // The router's settings load on import. Keep them off any installed
  // router's environment file, which a clean machine does not have.
  const keys = ['CODEX_ROUTER_ENV_FILE', 'CODEX_ROUTER_TOKEN'];
  const saved = keys.map(key => process.env[key]);
  process.env.CODEX_ROUTER_ENV_FILE = join(tmpdir(), `router-catalog-${process.pid}-missing.env`);
  process.env.CODEX_ROUTER_TOKEN = 'f'.repeat(64);
  let retiredModels;
  try {
    ({ retiredModels } = await import('../router/upstream.mjs'));
  } finally {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    });
  }
  const slugs = new Set(
    catalogFiles(join(root, 'catalog')).flatMap(name => {
      const value = readEntry(name);
      return (Array.isArray(value) ? value : [value]).map(entry => entry.slug);
    }),
  );
  assert.ok(retiredModels.size > 0);
  for (const [retired, replacement] of retiredModels) {
    assert.equal(slugs.has(`openrouter/${retired}`), false, retired);
    for (const slug of replacement.split(/, or /))
      assert.ok(slugs.has(slug), `${retired} names ${slug}, which the catalog lacks`);
  }
});

test('Muse Spark 1.3 takes every setting of the Muse Ember 1.1 entry under its own name', () => {
  assert.equal(museStandard.slug, 'openrouter/meta/muse-spark-1.3');
  assert.equal(museStandard.display_name, 'Muse Spark 1.3');
  assert.match(museStandard.description, /does not train on prompts or completions/);
  // Everything but the model's identity matches the Ember entry.
  const identity = ({ slug, display_name, description, ...rest }) => rest;
  assert.deepEqual(identity(museStandard), identity(muse));
});

test('Claude catalog entries match the model capabilities on each route', () => {
  for (const [name, slug, displayName, visibility, parallel] of [
    ['anthropic/sonnet.json', 'anthropic/claude-sonnet-5-6', 'Claude Sonnet 5.6', 'list', true],
    ['anthropic/opus.json', 'anthropic/claude-opus-5-6', 'Claude Opus 5.6', 'list', true],
    // OpenRouter-only entries stay usable by name, for threads that started on them.
    ['anthropic/sonnet-openrouter.json', 'openrouter/anthropic/claude-sonnet-5.6', 'Claude Sonnet 5.6', 'hide', false],
    ['anthropic/opus-openrouter.json', 'openrouter/anthropic/claude-opus-5.6', 'Claude Opus 5.6', 'hide', false],
  ]) {
    const entry = readEntry(name);
    assert.equal(entry.slug, slug);
    assert.equal(entry.display_name, displayName);
    assert.equal(entry.visibility, visibility);
    assert.equal(entry.context_window, 1000000);
    assert.equal(entry.max_context_window, 1000000);
    assert.equal(entry.effective_context_window_percent, 95);
    // Thinking cannot be turned off on these models, so `none` must not be offered.
    assert.deepEqual(
      entry.supported_reasoning_levels.map(level => level.effort),
      ['low', 'medium', 'high', 'xhigh', 'max'],
    );
    assert.equal(entry.default_reasoning_level, 'medium');
    // Anthropic's API runs parallel tool calls; OpenRouter lists no parallel_tool_calls parameter for Claude.
    assert.equal(entry.supports_parallel_tool_calls, parallel);
    assert.deepEqual(entry.input_modalities, ['text', 'image']);
  }
});

test('Claude Fable 5.2 has its own entry, effort levels, and default', () => {
  const fable = readEntry('anthropic/fable.json');
  assert.equal(fable.slug, 'anthropic/claude-fable-5-2');
  assert.equal(fable.display_name, 'Claude Fable 5.2');
  assert.equal(fable.visibility, 'list');
  assert.equal(fable.context_window, 1000000);
  assert.equal(fable.max_context_window, 1000000);
  assert.equal(fable.effective_context_window_percent, 95);
  // Thinking is always on, and Anthropic's default effort for it is high.
  assert.deepEqual(
    fable.supported_reasoning_levels.map(level => level.effort),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );
  assert.equal(fable.default_reasoning_level, 'high');
  assert.equal(fable.supports_parallel_tool_calls, true);
  assert.deepEqual(fable.input_modalities, ['text', 'image']);
  // Anthropic's API serves it only under 30-day retention.
  assert.match(fable.description, /30-day data retention, not under zero data retention/);
});

test('GPT-6.2 Sol on OpenRouter keeps its own name beside the native model', () => {
  const sol = readEntry('openai/gpt-sol-openrouter.json');
  assert.equal(sol.slug, 'openrouter/openai/gpt-6.2-sol');
  assert.equal(sol.display_name, 'GPT-6.2 Sol (OpenRouter)');
  assert.equal(sol.visibility, 'list');
  // Not the native default: OpenRouter bills a prompt of 272,000 tokens or more at twice the rate.
  assert.equal(sol.context_window, 272000);
  // OpenRouter rejects `ultra`, which the native model offers.
  assert.deepEqual(
    sol.supported_reasoning_levels.map(level => level.effort),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );
  assert.equal(sol.default_reasoning_level, 'low');
  assert.equal(sol.supports_search_tool, false);
  // OpenRouter lists no parallel_tool_calls parameter for it.
  assert.equal(sol.supports_parallel_tool_calls, false);
});

test("DeepSeek V4.1 Flash 1214 takes the 1017 entry's settings under its own name", () => {
  const flash1214 = readEntry('deepseek/deepseek-flash-1214.json');
  const identity = ['slug', 'display_name', 'description', 'priority'];
  const settings = entry => Object.fromEntries(Object.entries(entry).filter(([key]) => !identity.includes(key)));
  assert.equal(flash1214.slug, 'deepseek/deepseek-v4.1-flash-1214');
  assert.equal(flash1214.display_name, 'DeepSeek V4.1 Flash 1214');
  // The picker shows the description, so it names this release, not 1017.
  assert.equal(flash1214.description, deepseek.description.replace('Flash 1017', 'Flash 1214'));
  assert.match(flash1214.description, /^DeepSeek V4\.1 Flash 1214 through OpenRouter;/);
  assert.equal(flash1214.visibility, 'list');
  assert.deepEqual(settings(flash1214), settings(deepseek));
  assert.equal(deepseek.slug, 'deepseek/deepseek-v4.1-flash-1017');
  // 1017 stays the default, so the picker lists 1214 after it.
  assert.ok(flash1214.priority > deepseek.priority, 'DeepSeek 1214 must list after 1017');
});

test('the 1214 Ultra Sparks are the 1017 Ultra Sparks with a DeepSeek 1214 lead', () => {
  const identity = ['slug', 'display_name', 'description', 'priority'];
  const settings = entry => Object.fromEntries(Object.entries(entry).filter(([key]) => !identity.includes(key)));
  for (const [file, counterpart, slug, name] of [
    [
      'deepseek/ultra-spark-1214.json',
      ultraSpark,
      'ultra-spark/deepseek-v4.1-flash-1214',
      'DeepSeek V4.1 Flash 1214 · Ultra Spark Ember',
    ],
    [
      'deepseek/ultra-spark-private-1214.json',
      ultraSparkPrivate,
      'ultra-spark-private/deepseek-v4.1-flash-1214',
      'DeepSeek V4.1 Flash 1214 · Ultra Spark',
    ],
  ]) {
    const entry = readEntry(file);
    assert.equal(entry.slug, slug);
    assert.equal(entry.display_name, name);
    assert.equal(entry.description, counterpart.description.replace(/^DeepSeek /, 'DeepSeek 1214 '));
    assert.deepEqual(settings(entry), settings(counterpart), file);
    // The 1017 Ultra Sparks stay first, so the picker lists the 1214 ones after them.
    assert.ok(entry.priority > counterpart.priority, `${file} must list after the 1017 Ultra Spark`);
  }
});

test("GPT-6.3 Astra on OpenRouter takes Sol's terms under its own name", () => {
  const astra = readEntry('openai/gpt-astra-openrouter.json');
  assert.equal(astra.slug, 'openrouter/openai/gpt-6.3-astra');
  assert.equal(astra.display_name, 'GPT-6.3 Astra (OpenRouter)');
  assert.equal(
    astra.description,
    'OpenAI GPT-6.3 Astra through OpenRouter, billed to OpenRouter credit, separate from the native gpt-6.3-astra',
  );
  assert.equal(astra.visibility, 'list');
  assert.equal(astra.context_window, 272000);
  assert.deepEqual(
    astra.supported_reasoning_levels.map(level => level.effort),
    ['low', 'medium', 'high', 'xhigh', 'max'],
  );
  assert.equal(astra.default_reasoning_level, 'low');
  assert.equal(astra.supports_search_tool, false);
  assert.equal(astra.supports_parallel_tool_calls, false);
});

test('GPT-6.1 Terra on OpenRouter keeps its own name, and can turn its reasoning off', () => {
  const terra = readEntry('openai/gpt-terra-openrouter.json');
  assert.equal(terra.slug, 'openrouter/openai/gpt-6.1-terra');
  assert.equal(terra.display_name, 'GPT-6.1 Terra (OpenRouter)');
  assert.equal(
    terra.description,
    'OpenAI GPT-6.1 Terra through OpenRouter, billed to OpenRouter credit, separate from the native gpt-6.1-terra',
  );
  assert.equal(terra.visibility, 'list');
  assert.equal(terra.context_window, 272000);
  assert.equal(terra.max_context_window, 872000);
  // OpenRouter lists `none` for it, with reasoning optional.
  assert.deepEqual(
    terra.supported_reasoning_levels.map(level => level.effort),
    ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  );
  // The native model's default.
  assert.equal(terra.default_reasoning_level, 'low');
  assert.equal(terra.supports_search_tool, false);
  // OpenRouter lists no parallel_tool_calls parameter for it.
  assert.equal(terra.supports_parallel_tool_calls, false);
});

test('GPT-6 Luna on OpenRouter keeps its own name, and can turn its reasoning off', () => {
  const luna = readEntry('openai/gpt-luna-openrouter.json');
  assert.equal(luna.slug, 'openrouter/openai/gpt-6-luna');
  assert.equal(luna.display_name, 'GPT-6 Luna (OpenRouter)');
  assert.equal(luna.visibility, 'list');
  assert.equal(luna.context_window, 272000);
  // OpenRouter serves it at `none` with no reasoning tokens.
  assert.deepEqual(
    luna.supported_reasoning_levels.map(level => level.effort),
    ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  );
  assert.equal(luna.default_reasoning_level, 'medium');
  assert.equal(luna.supports_search_tool, false);
  // OpenRouter lists no parallel_tool_calls parameter for it.
  assert.equal(luna.supports_parallel_tool_calls, false);
});

test('OpenAI models on OpenRouter budget no more input than OpenRouter accepts', () => {
  // OpenRouter's 1,050,000-token context includes 128,000 tokens of output, leaving 922,000 of input;
  // the entries take native Codex's cap for the same models.
  for (const file of [
    'openai/gpt-sol-openrouter.json',
    'openai/gpt-astra-openrouter.json',
    'openai/gpt-luna-openrouter.json',
  ]) {
    const entry = readEntry(file);
    assert.equal(entry.max_context_window, 872000, file);
    assert.ok((entry.max_context_window * entry.effective_context_window_percent) / 100 <= 922000, file);
  }
});

test('Ultra Spark is DeepSeek with a delegation policy that keeps thread history away from workers', () => {
  const identity = [
    'slug',
    'display_name',
    'description',
    'priority',
    'default_reasoning_level',
    suffixField,
    'base_instructions',
    'model_messages',
  ];
  const capabilities = entry => Object.fromEntries(Object.entries(entry).filter(([key]) => !identity.includes(key)));
  assert.equal(ultraSpark.slug, 'ultra-spark/deepseek-v4.1-flash-1017');
  assert.equal(ultraSpark.display_name, 'DeepSeek V4.1 Flash 1017 · Ultra Spark Ember');
  assert.deepEqual(capabilities(ultraSpark), capabilities(deepseek));
  assert.equal(ultraSpark[suffixField], 'ultra-spark.md');
  assert.equal(ultraSpark.default_reasoning_level, 'max');
  const policy = readFileSync(join(root, 'prompts', 'ultra-spark.md'), 'utf8');
  assert.match(policy, new RegExp(`model: "${muse.slug.replaceAll('.', '\\.')}"`));
  assert.match(policy, /fork_context: false/);
  assert.match(policy, /Never fork this thread's history into a worker/);
});

test('Ultra Spark is the Ultra Spark Ember entry and policy with Muse Spark 1.3 workers', () => {
  const identity = ['slug', 'display_name', 'description', suffixField, 'base_instructions', 'model_messages'];
  const settings = entry => Object.fromEntries(Object.entries(entry).filter(([key]) => !identity.includes(key)));
  assert.equal(ultraSparkPrivate.slug, 'ultra-spark-private/deepseek-v4.1-flash-1017');
  assert.equal(ultraSparkPrivate.display_name, 'DeepSeek V4.1 Flash 1017 · Ultra Spark');
  assert.match(ultraSparkPrivate.description, /do not train on inputs/);
  assert.deepEqual(settings(ultraSparkPrivate), settings(ultraSpark));
  assert.equal(ultraSparkPrivate[suffixField], 'ultra-spark-private.md');
  // The two policies differ only in the worker model.
  const read = name => readFileSync(join(root, 'prompts', name), 'utf8');
  const ember = read('ultra-spark.md');
  const standard = read('ultra-spark-private.md');
  assert.equal(standard, ember.replaceAll(muse.slug, museStandard.slug));
  assert.doesNotMatch(standard, /Contributor/);
  assert.ok(!standard.includes(muse.slug));
  assert.match(standard, new RegExp(`model: "${museStandard.slug.replaceAll('.', '\\.')}"`));
});

test('catalog builds append an entry suffix and omit the router-only field from Codex', t => {
  const directory = mkdtempSync(join(tmpdir(), 'router-catalog-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'bundled.json'), '{"models":[]}\n');
  const result = spawnSync(
    process.execPath,
    [
      join(root, 'scripts', 'build-catalog.mjs'),
      '--bundled',
      join(directory, 'bundled.json'),
      '--catalog-dir',
      join(root, 'catalog'),
      '--instructions',
      join(root, 'prompts', 'openrouter-instructions.md'),
      '--persistent',
      join(root, 'prompts', 'openrouter-persistent.md'),
      '--output',
      join(directory, 'models.json'),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  const models = new Map(
    JSON.parse(readFileSync(join(directory, 'models.json'), 'utf8')).models.map(model => [model.slug, model]),
  );
  const policy = readFileSync(join(root, 'prompts', 'ultra-spark.md'), 'utf8');
  assert.equal(models.get(ultraSpark.slug).base_instructions, `${prompts.instructions}\n${policy}`);
  assert.equal(models.get(deepseek.slug).base_instructions, prompts.instructions);
  for (const model of models.values()) assert.equal(Object.hasOwn(model, suffixField), false);
});

test('catalog builds reject missing prompts, duplicate slugs, and replacements of bundled models', t => {
  const directory = mkdtempSync(join(tmpdir(), 'router-catalog-checks-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const instructions = join(root, 'prompts', 'openrouter-instructions.md');
  const persistent = join(root, 'prompts', 'openrouter-persistent.md');
  const build = (bundledModels, catalogEntries, promptArgs) => {
    const catalogDir = mkdtempSync(join(directory, 'catalog-'));
    catalogEntries.forEach((entry, index) => writeFileSync(join(catalogDir, `${index}.json`), JSON.stringify(entry)));
    writeFileSync(join(directory, 'bundled.json'), JSON.stringify({ models: bundledModels }));
    return spawnSync(
      process.execPath,
      [
        join(root, 'scripts', 'build-catalog.mjs'),
        '--bundled',
        join(directory, 'bundled.json'),
        '--catalog-dir',
        catalogDir,
        ...promptArgs,
        '--output',
        join(directory, 'models.json'),
      ],
      { encoding: 'utf8' },
    );
  };
  const prompted = ['--instructions', instructions, '--persistent', persistent];
  const entry = { slug: 'openrouter/vendor/model' };

  assert.equal(build([], [entry], prompted).status, 0);
  assert.match(
    build([], [entry], ['--instructions', instructions, '--persistent', join(directory, 'missing.md')]).stderr,
    /Prompt file not found/,
  );
  assert.match(
    build([], [entry], ['--instructions', instructions]).stderr,
    /Pass both --instructions and --persistent/,
  );
  assert.match(build([], [entry, { ...entry }], prompted).stderr, /duplicate catalog slug openrouter\/vendor\/model/);
  assert.match(
    build(
      [{ slug: 'openrouter/vendor/bundled', context_window: 272000 }],
      [{ slug: 'openrouter/vendor/bundled', context_window: 999999 }],
      prompted,
    ).stderr,
    /openrouter\/vendor\/bundled would replace a bundled Codex model/,
  );
  assert.match(
    build([], [{ slug: 'open-router/vendor/typo' }], prompted).stderr,
    /open-router\/vendor\/typo must start with anthropic\/, deepseek\/, openrouter\/, ultra-spark\/, or ultra-spark-private\//,
  );
  for (const slug of ['openrouter/', 'ultra-spark-private/', 'deepseek/ spaced', 'anthropic//claude']) {
    assert.match(build([], [{ slug }], prompted).stderr, /needs a model name after its prefix/, slug);
  }
});

test('catalog builds read entries from vendor folders', t => {
  const directory = mkdtempSync(join(tmpdir(), 'router-catalog-folders-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const catalogDir = join(directory, 'catalog');
  for (const [vendor, slug] of [
    ['vendor-b', 'openrouter/vendor-b/model'],
    ['vendor-a', 'openrouter/vendor-a/model'],
  ]) {
    mkdirSync(join(catalogDir, vendor), { recursive: true });
    writeFileSync(join(catalogDir, vendor, 'model.json'), JSON.stringify({ slug }));
  }
  writeFileSync(join(directory, 'bundled.json'), JSON.stringify({ models: [] }));
  const built = spawnSync(
    process.execPath,
    [
      join(root, 'scripts', 'build-catalog.mjs'),
      '--bundled',
      join(directory, 'bundled.json'),
      '--catalog-dir',
      catalogDir,
      '--instructions',
      join(root, 'prompts', 'openrouter-instructions.md'),
      '--persistent',
      join(root, 'prompts', 'openrouter-persistent.md'),
      '--output',
      join(directory, 'models.json'),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(built.status, 0, built.stderr);
  const slugs = JSON.parse(readFileSync(join(directory, 'models.json'), 'utf8')).models.map(model => model.slug);
  assert.deepEqual(slugs, ['openrouter/vendor-a/model', 'openrouter/vendor-b/model']);
  assert.deepEqual(catalogFiles(catalogDir), ['vendor-a/model.json', 'vendor-b/model.json']);
});

test('the catalog list works on Node 20.0, whose readdir ignores the recursive option', async () => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const expected = catalogFiles(join(root, 'catalog'));
  const original = fs.readdirSync;
  fs.readdirSync = (path, options) => original(path, options?.recursive ? { ...options, recursive: false } : options);
  syncBuiltinESMExports();
  try {
    assert.deepEqual(catalogFiles(join(root, 'catalog')), expected);
    assert.ok(
      expected.length > 0 && expected.every(name => /^[a-z]+\/[a-z0-9.-]+\.json$/.test(name)),
      expected.join(', '),
    );
  } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
  }
});

test('prompt suffixes must name a file in the prompts directory', () => {
  for (const suffix of ['../secret.md', 'ultra-spark.txt', '/etc/passwd']) {
    assert.throws(
      () => applyOpenRouterPrompts({ slug: 'openrouter/vendor/model', [suffixField]: suffix }, prompts),
      /must name a \.md file/,
    );
  }
});

test('verify-catalog checks router entries against the repository and reports what /model lists', t => {
  const directory = mkdtempSync(join(tmpdir(), 'router-verify-catalog-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const catalogFile = join(directory, 'models.json');
  writeFileSync(
    join(directory, 'bundled.json'),
    JSON.stringify({
      models: [
        { slug: 'gpt-6-astra', visibility: 'list' },
        { slug: 'codex-auto-review', visibility: 'hide' },
      ],
    }),
  );
  const build = nativeModels =>
    spawnSync(
      process.execPath,
      [
        join(root, 'scripts', 'build-catalog.mjs'),
        '--bundled',
        join(directory, 'bundled.json'),
        '--catalog-dir',
        join(root, 'catalog'),
        '--instructions',
        join(root, 'prompts', 'openrouter-instructions.md'),
        '--persistent',
        join(root, 'prompts', 'openrouter-persistent.md'),
        '--native-models',
        nativeModels,
        '--output',
        catalogFile,
      ],
      { encoding: 'utf8' },
    );
  const verify = (...args) =>
    spawnSync(process.execPath, [join(root, 'scripts', 'verify-catalog.mjs'), ...args], { encoding: 'utf8' });
  const edit = change => {
    const catalog = JSON.parse(readFileSync(catalogFile, 'utf8'));
    change(new Map(catalog.models.map(model => [model.slug, model])), catalog);
    writeFileSync(catalogFile, JSON.stringify(catalog));
  };

  assert.equal(build('show').status, 0);
  assert.equal(verify(catalogFile).status, 0, verify(catalogFile).stderr);
  const shown = verify('--report', catalogFile);
  assert.equal(
    shown.stdout,
    'Router models: anthropic/claude-fable-5-2, anthropic/claude-opus-5-6, anthropic/claude-sonnet-5-6, ' +
      `${deepseek.slug}, deepseek/deepseek-v4.1-flash-1214, ${ultraSpark.slug}, ultra-spark/deepseek-v4.1-flash-1214, ${ultraSparkPrivate.slug}, ultra-spark-private/deepseek-v4.1-flash-1214, ${muse.slug}, ${museStandard.slug}, openrouter/openai/gpt-6.3-astra, openrouter/openai/gpt-6-luna, openrouter/openai/gpt-6.2-sol, openrouter/openai/gpt-6.1-terra\n` +
      'Router models usable by name: openrouter/anthropic/claude-opus-5.6, openrouter/anthropic/claude-sonnet-5.6\n' +
      'Native OpenAI models: 1 in /model (require a ChatGPT plan)\n',
  );
  assert.equal(build('hide').status, 0);
  assert.match(verify('--report', catalogFile).stdout, /^Native OpenAI models: hidden from \/model$/m);

  // Limits come from the repository's entries, so a changed window is caught without a hardcoded size.
  edit(models => {
    models.get(deepseek.slug).context_window -= 1;
  });
  let result = verify(catalogFile);
  assert.equal(result.status, 1);
  assert.equal(
    result.stderr,
    `${deepseek.slug} has context_window ${deepseek.context_window - 1}, ` +
      `but the repository sets ${deepseek.context_window}; rerun the installer.\n`,
  );
  assert.equal(build('hide').status, 0);
  edit(models => {
    models.get(muse.slug).model_messages.persistent_instructions += 'x';
  });
  assert.match(verify(catalogFile).stderr, /^The prompts for openrouter\/meta\/muse-ember-1\.1 differ/);
  assert.equal(build('show').status, 0);
  edit(models => {
    models.get(muse.slug).supported_reasoning_levels[0].effort = 'none';
  });
  result = verify(catalogFile);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /^openrouter\/meta\/muse-ember-1\.1 differs from the repository in supported_reasoning_levels;/,
  );
  assert.equal(build('show').status, 0);
  edit(models => {
    models.get(deepseek.slug)[suffixField] = 'ultra-spark.md';
  });
  result = verify(catalogFile);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    new RegExp(`^${deepseek.slug.replaceAll('.', '\\.')} differs from the repository in ${suffixField};`),
  );
  assert.equal(build('show').status, 0);
  edit((models, catalog) => {
    catalog.models = catalog.models.filter(model => model.slug !== ultraSpark.slug);
  });
  assert.match(verify(catalogFile).stderr, /^The model catalog lacks ultra-spark\/deepseek-v4\.1-flash-1017;/);
  assert.equal(build('show').status, 0);
  edit((models, catalog) => {
    catalog.models.push({ ...models.get(ultraSparkPrivate.slug), slug: 'ultra-spark-private/stale' });
  });
  assert.match(
    verify(catalogFile).stderr,
    /^The model catalog has ultra-spark-private\/stale, which the repository does not;/,
  );
  writeFileSync(catalogFile, 'not json');
  result = verify(catalogFile);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^Cannot read the model catalog .*; rerun the installer\.\n$/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
  assert.equal(verify().status, 2);
  assert.equal(verify('--report').status, 2);
});

// Every router entry in the catalog, whether its file holds one object or an
// array of them, for the contract tests below.
const routerEntries = () => {
  const collected = [];
  for (const name of catalogFiles(join(root, 'catalog'))) {
    const value = readEntry(name);
    const list = Array.isArray(value) ? value : [value];
    assert.ok(list.length > 0, `${name}: no model entries`);
    for (const entry of list) {
      assert.ok(
        entry !== null && typeof entry === 'object' && !Array.isArray(entry),
        `${name}: model entry must be an object`,
      );
      collected.push({ name, entry });
    }
  }
  assert.ok(collected.length > 0, 'the catalog has no router entries');
  return collected;
};

test('every catalog entry has a unique slug on a router prefix', () => {
  const seen = new Set();
  for (const { name, entry } of routerEntries()) {
    assert.equal(typeof entry.slug, 'string', `${name}: missing model slug`);
    assert.ok(entry.slug.length > 0, `${name}: missing model slug`);
    // The same prefix rules the catalog build enforces (see scripts/build-catalog.mjs).
    assert.ok(
      usesOpenRouterPrompts(entry.slug),
      `${entry.slug}: must start with anthropic/, deepseek/, openrouter/, ultra-spark/, or ultra-spark-private/`,
    );
    assert.ok(namesRouterModel(entry.slug), `${entry.slug}: needs a model name after its prefix`);
    assert.ok(!seen.has(entry.slug), `duplicate catalog slug ${entry.slug}`);
    seen.add(entry.slug);
  }
});

test('every catalog entry names and describes its model for the picker', () => {
  for (const { name, entry } of routerEntries()) {
    const where = `${name}: ${entry.slug}`;
    assert.equal(typeof entry.display_name, 'string', `${where}: missing display name`);
    assert.ok(entry.display_name.length > 0, `${where}: missing display name`);
    assert.equal(typeof entry.description, 'string', `${where}: missing description`);
    assert.ok(entry.description.length > 0, `${where}: missing description`);
    // verify-catalog.mjs lists every entry whose visibility is not `hide`.
    assert.ok(['list', 'hide'].includes(entry.visibility), `${where}: visibility must be list or hide`);
    assert.equal(typeof entry.supported_in_api, 'boolean', `${where}: supported_in_api must be a boolean`);
    assert.ok(
      Number.isInteger(entry.priority) && entry.priority >= 0,
      `${where}: priority must be a non-negative integer`,
    );
  }
});

test('every catalog entry sets positive context limits with room for the thread', () => {
  for (const { name, entry } of routerEntries()) {
    const where = `${name}: ${entry.slug}`;
    for (const field of ['context_window', 'max_context_window']) {
      assert.ok(Number.isInteger(entry[field]) && entry[field] > 0, `${where}: ${field} must be a positive integer`);
    }
    assert.ok(
      entry.max_context_window >= entry.context_window,
      `${where}: max_context_window must cover context_window`,
    );
    assert.ok(
      typeof entry.effective_context_window_percent === 'number' &&
        entry.effective_context_window_percent > 0 &&
        entry.effective_context_window_percent <= 100,
      `${where}: effective_context_window_percent must be a percentage`,
    );
    assert.ok(
      entry.auto_compact_token_limit === null ||
        (Number.isInteger(entry.auto_compact_token_limit) && entry.auto_compact_token_limit > 0),
      `${where}: auto_compact_token_limit must be null or a positive integer`,
    );
  }
});

test('every catalog entry offers valid reasoning levels that include its default', () => {
  // Effort names the router handles: OpenRouter's standard levels plus the
  // values its translation maps (see router/adapt.mjs and router/anthropic.mjs).
  const knownEfforts = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'none', 'minimal']);
  for (const { name, entry } of routerEntries()) {
    const where = `${name}: ${entry.slug}`;
    assert.ok(
      Array.isArray(entry.supported_reasoning_levels) && entry.supported_reasoning_levels.length > 0,
      `${where}: needs at least one reasoning level`,
    );
    const efforts = entry.supported_reasoning_levels.map(level => {
      assert.ok(
        level !== null && typeof level === 'object' && !Array.isArray(level),
        `${where}: reasoning level must be an object`,
      );
      assert.ok(knownEfforts.has(level.effort), `${where}: unknown reasoning effort ${String(level.effort)}`);
      assert.equal(typeof level.description, 'string', `${where}: reasoning level needs a description`);
      assert.ok(level.description.length > 0, `${where}: reasoning level needs a description`);
      return level.effort;
    });
    assert.equal(new Set(efforts).size, efforts.length, `${where}: reasoning efforts must be unique`);
    assert.ok(
      efforts.includes(entry.default_reasoning_level),
      `${where}: default_reasoning_level must be one of the offered efforts`,
    );
  }
});

test('every catalog entry renders the maintained prompts into its message template', () => {
  for (const { name, entry } of routerEntries()) {
    const where = `${name}: ${entry.slug}`;
    assert.equal(typeof entry.base_instructions, 'string', `${where}: missing base instructions`);
    assert.ok(entry.base_instructions.length > 0, `${where}: missing base instructions`);
    assert.ok(
      entry.model_messages !== null && typeof entry.model_messages === 'object' && !Array.isArray(entry.model_messages),
      `${where}: missing model messages`,
    );
    for (const field of ['instructions_template', 'persistent_instructions']) {
      assert.equal(typeof entry.model_messages[field], 'string', `${where}: missing ${field}`);
      assert.ok(entry.model_messages[field].length > 0, `${where}: missing ${field}`);
    }
    // The renderer writes the same text to both (see scripts/openrouter-prompts.mjs).
    assert.equal(
      entry.model_messages.instructions_template,
      entry.base_instructions,
      `${where}: instructions_template must match base_instructions`,
    );
    const suffix = entry[suffixField];
    if (suffix !== undefined) {
      assert.match(
        suffix,
        /^[a-z0-9-]+\.md$/,
        `${where}: ${suffixField} must name a .md file in the prompts directory`,
      );
      assert.ok(existsSync(join(root, 'prompts', suffix)), `${where}: prompt suffix ${suffix} is missing`);
    }
  }
});

test('every catalog entry declares text input and its tool and shell support', () => {
  for (const { name, entry } of routerEntries()) {
    const where = `${name}: ${entry.slug}`;
    assert.ok(
      Array.isArray(entry.input_modalities) && entry.input_modalities.length > 0,
      `${where}: needs at least one input modality`,
    );
    for (const modality of entry.input_modalities) {
      assert.equal(typeof modality, 'string', `${where}: input modality must be a string`);
      assert.ok(modality.length > 0, `${where}: input modality must be a string`);
    }
    assert.ok(entry.input_modalities.includes('text'), `${where}: input modalities must include text`);
    assert.equal(
      typeof entry.supports_parallel_tool_calls,
      'boolean',
      `${where}: supports_parallel_tool_calls must be a boolean`,
    );
    assert.equal(typeof entry.supports_search_tool, 'boolean', `${where}: supports_search_tool must be a boolean`);
    assert.equal(typeof entry.shell_type, 'string', `${where}: missing shell type`);
    assert.ok(entry.shell_type.length > 0, `${where}: missing shell type`);
  }
});
