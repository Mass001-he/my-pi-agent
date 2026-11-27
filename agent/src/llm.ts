import path from 'node:path';
import {
	createProvider,
	envApiKeyAuth,
	type Api,
	type Model,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import {
	builtinModels,
	getBuiltinModels,
	type BuiltinProvider,
} from '@earendil-works/pi-ai/providers/all';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { REPO_ROOT } from './config.js';

/**
 * 已支持的 LLM provider 预设。
 *
 * 只声明"默认值"：API key、baseUrl、model 都可以被环境变量覆盖，
 * 因此新增 OpenAI 兼容服务时只需加一项预设（或直接用通用 LLM_* 变量）。
 */
interface ProviderPreset {
	/** 该 provider 使用的 pi API 协议。 */
	readonly api: Api;
	/** 官方默认 baseUrl（可被 {PREFIX}_BASE_URL / LLM_BASE_URL 覆盖）。 */
	readonly baseUrl: string;
}

const PROVIDER_PRESETS: Readonly<Record<string, ProviderPreset>> = {
	deepseek: {
		api: 'openai-completions',
		baseUrl: 'https://api.deepseek.com',
	},
	openai: { api: 'openai-completions', baseUrl: 'https://api.openai.com/v1' },
	// MiniMax 国内站只提供 Anthropic 协议端点（/anthropic），不是 OpenAI 兼容协议。
	'minimax-cn': {
		api: 'anthropic-messages',
		baseUrl: 'https://api.minimaxi.com/anthropic',
	},
};

/** 未显式设置 LLM_PROVIDER 时的自动探测顺序（取第一个配置了 key 的 provider）。 */
const AUTO_DETECT_ORDER = ['deepseek', 'openai', 'minimax-cn'] as const;

/** 未命中 pi 目录、且未配置 MAX_TOKENS_DEFAULT 时，合成模型的默认输出上限。 */
const DEFAULT_MAX_TOKENS = 8_192;
/** 未命中 pi 目录时，合成模型的默认上下文窗口。 */
const DEFAULT_CONTEXT_WINDOW = 128_000;

/** 一次 LLM 调用的完整配置。 */
export interface LlmConfig {
	/** provider 标识，同时作为 pi Model.provider。 */
	provider: string;
	/** pi API 协议，如 openai-completions。 */
	api: Api;
	/** API key，仅保存在内存中。 */
	apiKey: string;
	/** 请求的 baseUrl。 */
	baseUrl: string;
	/** 模型 id。 */
	modelId: string;
	/** provider 对应的环境变量前缀，如 DEEPSEEK。 */
	envPrefix: string;
}

/**
 * 从仓库根目录加载 .env。
 *
 * .env 不存在时不报错，允许完全通过真实环境变量注入配置；
 * 其余读取失败（如权限问题）会原样抛出。
 */
export function loadProjectEnv(): void {
	try {
		process.loadEnvFile(path.join(REPO_ROOT, '.env'));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw error;
		}
	}
}

/**
 * 解析当前生效的 LLM 配置。
 *
 * 读取优先级（key / baseUrl / model 各自独立）：
 *   1. 通用覆盖：LLM_API_KEY / LLM_BASE_URL / LLM_MODEL / LLM_API
 *   2. provider 专属：{PREFIX}_API_KEY / {PREFIX}_BASE_URL / {PREFIX}_MODEL
 *   3. provider 预设（PROVIDER_PRESETS）
 *   4. pi 内置模型目录中的同 id 模型
 *
 * Returns:
 *   LlmConfig: 归一化后的配置。
 *
 * Raises:
 *   Error: provider 无法推断、缺少 API key，或 baseUrl / model 无法确定。
 */
export function resolveLlmConfig(): LlmConfig {
	const provider =
		pick(process.env.LLM_PROVIDER)?.toLowerCase() ?? detectProvider();
	const envPrefix = toEnvPrefix(provider);
	const preset = PROVIDER_PRESETS[provider];
	const catalogModels = findCatalogModels(provider);

	const apiKey = pick(
		process.env.LLM_API_KEY,
		process.env[`${envPrefix}_API_KEY`],
	);
	if (!apiKey) {
		throw new Error(
			`缺少 LLM API key：请设置 LLM_API_KEY 或 ${envPrefix}_API_KEY（当前 provider: ${provider}）`,
		);
	}

	const modelId = pick(
		process.env.LLM_MODEL,
		process.env[`${envPrefix}_MODEL`],
		catalogModels[0]?.id,
	);
	if (!modelId) {
		throw new Error(
			`无法确定模型 id：请设置 LLM_MODEL 或 ${envPrefix}_MODEL（当前 provider: ${provider}）`,
		);
	}

	const catalogModel = catalogModels.find((model) => model.id === modelId);
	const api =
		pick(process.env.LLM_API) ??
		preset?.api ??
		catalogModel?.api ??
		'openai-completions';

	const baseUrl = pick(
		process.env.LLM_BASE_URL,
		process.env[`${envPrefix}_BASE_URL`],
		preset?.baseUrl,
		catalogModel?.baseUrl,
	);
	if (!baseUrl) {
		throw new Error(
			`无法确定 baseUrl：请设置 LLM_BASE_URL 或 ${envPrefix}_BASE_URL（当前 provider: ${provider}）`,
		);
	}

	return { provider, api, apiKey, baseUrl, modelId, envPrefix };
}

/**
 * 基于配置构造 pi 的 Model 实例。
 *
 * 命中 pi 内置目录时复用其元数据（contextWindow、cost、compat 等），
 * 只覆盖 baseUrl；未命中时（如自定义模型 id）合成一个最小可用的
 * OpenAI 兼容模型。
 *
 * Args:
 *   config: resolveLlmConfig() 的结果。
 *
 * Returns:
 *   Model<Api>: 可直接传给 Agent 的模型实例。
 */
export function createModel(config: LlmConfig): Model<Api> {
	const catalogModel = findCatalogModels(config.provider).find(
		(model) => model.id === config.modelId && model.api === config.api,
	);

	if (catalogModel) {
		// pi 目录中的模型带有正确的 compat（如 deepseek 的 reasoning 字段），优先复用。
		const merged: Model<Api> = { ...catalogModel, baseUrl: config.baseUrl };
		return merged;
	}

	return {
		id: config.modelId,
		name: config.modelId,
		api: config.api,
		provider: config.provider,
		baseUrl: config.baseUrl,
		reasoning: false,
		input: ['text'],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: DEFAULT_CONTEXT_WINDOW,
		maxTokens: parsePositiveInt(
			process.env.MAX_TOKENS_DEFAULT,
			DEFAULT_MAX_TOKENS,
		),
	};
}

/**
 * 构造 pi-agent-core 0.85+ 要求的 streamFn。
 *
 * 新版本把"如何发起 LLM 请求"从 Agent 内部拆了出来，必须显式注入：
 * 这里用 pi-ai 的 Models 集合承载 provider 目录与 API 分发，
 * 未知 provider（例如自定义 OpenAI 兼容代理）则现场注册一个 provider。
 *
 * Args:
 *   config: resolveLlmConfig() 的结果。
 *
 * Returns:
 *   StreamFn: 可直接传给 Agent 的流式请求函数。
 */
export function createStreamFn(config: LlmConfig): StreamFn {
	const models = builtinModels();

	// 内置目录已覆盖 deepseek / openai / minimax-cn 等预设；
	// 其余 provider id 视为自定义实现，统一按 OpenAI 兼容协议接入。
	if (!models.getProvider(config.provider)) {
		models.setProvider(
			createProvider({
				id: config.provider,
				name: config.provider,
				baseUrl: config.baseUrl,
				// 具体 key 由 Agent 的 getApiKey 通过 options.apiKey 注入，
				// 这里的 env 列表为空，仅提供 auth 声明让 Models 接受显式 key。
				auth: {
					apiKey: envApiKeyAuth(`${config.provider} API key`, []),
				},
				models: [createModel(config)],
				api: openAICompletionsApi(),
			}),
		);
	}

	// 不在这里缓存 model：Agent 每轮都会把当前 model 传进来，
	// Models 负责按 model.api 选择对应的 API 适配器。
	return (model, context, options) =>
		models.streamSimple(model, context, options);
}

/**
 * 在未显式指定 provider 时，按固定顺序挑选第一个配置了 API key 的 provider。
 *
 * Returns:
 *   string: provider 名称。
 *
 * Raises:
 *   Error: 所有已知 provider 都没有配置 key。
 */
function detectProvider(): string {
	for (const provider of AUTO_DETECT_ORDER) {
		if (pick(process.env[`${toEnvPrefix(provider)}_API_KEY`])) {
			return provider;
		}
	}
	throw new Error(
		'无法推断 LLM provider：请设置 LLM_PROVIDER，或至少配置 DEEPSEEK_API_KEY / OPENAI_API_KEY / MINIMAX_CN_API_KEY 之一',
	);
}

/**
 * 由 provider 名推导环境变量前缀，如 minimax-cn → MINIMAX_CN。
 *
 * Args:
 *   provider: provider 标识。
 *
 * Returns:
 *   string: 大写、非字母数字转为下划线的前缀。
 */
function toEnvPrefix(provider: string): string {
	return provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

/**
 * 查找 pi 内置模型目录中某个 provider 的全部模型。
 *
 * Args:
 *   provider: provider 标识；不在目录中时返回空数组。
 *
 * Returns:
 *   Model<Api>[]: 该 provider 的目录模型列表。
 */
function findCatalogModels(provider: string): Model<Api>[] {
	// getBuiltinModels 的泛型签名绑定在生成的 MODELS key 上，
	// 这里按运行时 provider 查询后统一放宽类型。
	return getBuiltinModels(
		provider as BuiltinProvider,
	) as unknown as Model<Api>[];
}

/**
 * 返回第一个非空白字符串，用于多级配置回退。
 *
 * Args:
 *   values: 按优先级排列的候选值。
 *
 * Returns:
 *   string | undefined: 首个有效值。
 */
function pick(...values: Array<string | undefined>): string | undefined {
	for (const value of values) {
		const trimmed = value?.trim();
		if (trimmed) {
			return trimmed;
		}
	}
	return undefined;
}

/**
 * 解析正整数环境变量，非法值回退到默认值。
 *
 * Args:
 *   raw: 原始环境变量字符串。
 *   fallback: 兜底值。
 *
 * Returns:
 *   number: 解析结果。
 */
function parsePositiveInt(raw: string | undefined, fallback: number): number {
	const value = Number.parseInt(raw ?? String(fallback), 10);
	return Number.isFinite(value) && value > 0 ? value : fallback;
}
