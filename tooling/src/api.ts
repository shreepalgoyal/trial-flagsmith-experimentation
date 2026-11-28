/**
 * Thin, typed-ish client over the Flagsmith Management API.
 *
 * Every call takes the same credential the Flagsmith CLI uses: an
 * organisation master API key sent as `Authorization: Api-Key <key>`.
 * Personal tokens (`Token <key>`) also work.
 */

export type Json = Record<string, any>;

export type ApiOptions = {
  apiUrl: string;
  token: string;
};

function asList(payload: any): Json[] {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.results)) return payload.results;
  return [];
}

export class FlagsmithApiError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string, method: string, path: string) {
    super(`${method} ${path} → ${status} ${body.slice(0, 400)}`);
    this.status = status;
    this.body = body;
  }
}

export function createApi({ apiUrl, token }: ApiOptions) {
  const root = `${apiUrl.replace(/\/$/, "")}/api/v1`;

  async function call(
    method: string,
    path: string,
    body?: Json,
  ): Promise<any> {
    const res = await fetch(`${root}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Api-Key ${token}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new FlagsmithApiError(res.status, text, method, path);
    return text ? JSON.parse(text) : null;
  }

  const get = (p: string) => call("GET", p);
  const post = (p: string, b: Json) => call("POST", p, b);
  const patch = (p: string, b: Json) => call("PATCH", p, b);
  const del = (p: string) => call("DELETE", p);

  return {
    root,
    call,

    async version(): Promise<Json> {
      const res = await fetch(`${apiUrl.replace(/\/$/, "")}/version/`);
      return (await res.json()) as Json;
    },

    async listProjects(): Promise<Json[]> {
      return asList(await get("/projects/"));
    },

    async listEnvironments(projectId: number): Promise<Json[]> {
      return asList(await get(`/environments/?project=${projectId}`));
    },

    async listFeatures(projectId: number): Promise<Json[]> {
      return asList(await get(`/projects/${projectId}/features/?page_size=200`));
    },

    async getFeature(projectId: number, featureId: number): Promise<Json> {
      return get(`/projects/${projectId}/features/${featureId}/`);
    },

    async createFeature(projectId: number, body: Json): Promise<Json> {
      return post(`/projects/${projectId}/features/`, body);
    },

    async updateFeature(
      projectId: number,
      featureId: number,
      body: Json,
    ): Promise<Json> {
      return patch(`/projects/${projectId}/features/${featureId}/`, body);
    },

    async deleteFeature(projectId: number, featureId: number): Promise<void> {
      await del(`/projects/${projectId}/features/${featureId}/`);
    },

    async createMvOption(
      projectId: number,
      featureId: number,
      body: Json,
    ): Promise<Json> {
      return post(`/projects/${projectId}/features/${featureId}/mv-options/`, {
        feature: featureId,
        type: "unicode",
        ...body,
      });
    },

    async updateMvOption(
      projectId: number,
      featureId: number,
      optionId: number,
      body: Json,
    ): Promise<Json> {
      return call(
        "PUT",
        `/projects/${projectId}/features/${featureId}/mv-options/${optionId}/`,
        body,
      );
    },

    async listMetrics(envKey: string): Promise<Json[]> {
      return asList(await get(`/environments/${envKey}/experiment-metrics/`));
    },

    async createMetric(envKey: string, body: Json): Promise<Json> {
      return post(`/environments/${envKey}/experiment-metrics/`, body);
    },

    async updateMetric(envKey: string, id: number, body: Json): Promise<Json> {
      return patch(`/environments/${envKey}/experiment-metrics/${id}/`, body);
    },

    async listExperiments(envKey: string): Promise<Json[]> {
      return asList(await get(`/environments/${envKey}/experiments/`));
    },

    async getExperiment(envKey: string, id: number): Promise<Json> {
      return get(`/environments/${envKey}/experiments/${id}/`);
    },

    async createExperiment(envKey: string, body: Json): Promise<Json> {
      return post(`/environments/${envKey}/experiments/`, body);
    },

    async updateExperiment(
      envKey: string,
      id: number,
      body: Json,
    ): Promise<Json> {
      return patch(`/environments/${envKey}/experiments/${id}/`, body);
    },
  };
}

export type Api = ReturnType<typeof createApi>;
