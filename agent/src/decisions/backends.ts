import type { DecisionBackendConfig, DecisionRequest } from './types.js';

// How each backend is reached. They all take the same `/v1/systemone` body, so a
// backend is only a transport, a credential and a default model.
//
// AWS clients are imported when first used: a host on Jev never loads them.

/** An API key, or a function that fetches it (from a secret store, say) each time it is needed. */
export type ApiKey = string | (() => string | Promise<string>);

export interface BackendOptions {
  /** Keys by backend. They belong to the host, never to the config. */
  apiKeys?: Partial<Record<DecisionBackendConfig['type'], ApiKey>>;
  /**
   * Hosts (with port, if any) that a `strands-decider` `url` may point at. The config can come from a
   * session's row, so without this it could send users' messages, and the key, anywhere. An empty
   * list refuses every URL.
   */
  allowedHosts?: readonly string[];
  /** Replaces the global `fetch`. */
  fetch?: typeof fetch;
}

export interface CallOptions {
  signal: AbortSignal;
  correlationId?: string;
}

export interface Backend {
  /** What to report as the model when the response does not say. */
  model: string;
  /** Sends the request and returns the parsed response, unchecked. */
  send(request: DecisionRequest, options: CallOptions): Promise<unknown>;
}

const JEV_URL = 'https://api.typesafe.ai/v1/systemone';
const LIQUID_URL = 'https://api.liquid.ai/decisions/v1/systemone';

/** Once per backend, so a warm client keeps its connections. */
function once<T>(create: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => (value ??= create());
}

/** Exactly the documented fields: vLLM rejects a request with any other. */
function bodyOf({ state, questions }: DecisionRequest, model: string | undefined) {
  return {
    ...(model === undefined ? {} : { model }),
    state,
    questions: Object.fromEntries(
      Object.entries(questions).map(([id, { type, instructions, criteria }]) => [
        id,
        { type, instructions, ...(criteria === undefined ? {} : { criteria }) },
      ]),
    ),
  };
}

function http(url: string, name: DecisionBackendConfig['type'], model: string | undefined, options: BackendOptions): Backend {
  const { apiKeys, fetch: send = fetch } = options;
  const apiKey = apiKeys?.[name];
  if (apiKey === undefined && name !== 'strands-decider') throw new Error(`decisions: the ${name} backend needs an API key`);
  return {
    model: model ?? name,
    async send(request, { signal, correlationId }) {
      const key = typeof apiKey === 'function' ? await apiKey() : apiKey;
      const response = await send(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key === undefined ? {} : { authorization: `Bearer ${key}` }),
          ...(correlationId === undefined ? {} : { 'x-correlation-id': correlationId }),
        },
        body: JSON.stringify(bodyOf(request, model)),
        // A redirect would take the request past the allowlist.
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        // The body can quote the user's message, so it stays out of the error and the logs.
        await response.body?.cancel();
        throw new Error(`${name} answered ${response.status}`);
      }
      return response.json();
    },
  };
}

function lambda(functionName: string, region: string | undefined, model: string | undefined): Backend {
  const load = once(async () => {
    const { LambdaClient, InvokeCommand } = await import('@aws-sdk/client-lambda');
    return { client: new LambdaClient({ maxAttempts: 1, ...(region === undefined ? {} : { region }) }), InvokeCommand };
  });
  return {
    model: model ?? 'strands-decider',
    async send(request, { signal }) {
      const { client, InvokeCommand } = await load();
      const result = await client.send(
        new InvokeCommand({ FunctionName: functionName, Payload: JSON.stringify(bodyOf(request, model)) }),
        { abortSignal: signal },
      );
      if (result.FunctionError !== undefined) throw new Error(`strands-decider function failed: ${result.FunctionError}`);
      return JSON.parse(new TextDecoder().decode(result.Payload));
    },
  };
}

function sageMaker(endpointName: string, region: string | undefined, model: string | undefined): Backend {
  const load = once(async () => {
    const { SageMakerRuntimeClient, InvokeEndpointCommand } = await import('@aws-sdk/client-sagemaker-runtime');
    return {
      client: new SageMakerRuntimeClient({ maxAttempts: 1, ...(region === undefined ? {} : { region }) }),
      InvokeEndpointCommand,
    };
  });
  return {
    model: model ?? 'strands-decider',
    async send(request, { signal }) {
      const { client, InvokeEndpointCommand } = await load();
      const result = await client.send(
        new InvokeEndpointCommand({
          EndpointName: endpointName,
          ContentType: 'application/json',
          Accept: 'application/json',
          Body: JSON.stringify(bodyOf(request, model)),
        }),
        { abortSignal: signal },
      );
      return JSON.parse(new TextDecoder().decode(result.Body));
    },
  };
}

export function createBackend(config: DecisionBackendConfig, options: BackendOptions): Backend {
  switch (config.type) {
    case 'jev':
      return http(JEV_URL, 'jev', config.model ?? 'jev-latest', options);
    case 'liquid':
      return http(LIQUID_URL, 'liquid', config.model ?? 'd1:latest', options);
    case 'strands-decider': {
      const { url, functionName, endpointName, region, model } = config;
      if (functionName !== undefined) return lambda(functionName, region, model);
      if (endpointName !== undefined) return sageMaker(endpointName, region, model);
      if (url === undefined) throw new Error('decisions: strands-decider needs a url, functionName or endpointName');
      const { host } = new URL(url);
      if (!options.allowedHosts?.includes(host)) throw new Error(`decisions: host "${host}" is not in allowedHosts`);
      return http(`${url.replace(/\/+$/, '')}/v1/systemone`, 'strands-decider', model, options);
    }
  }
}
