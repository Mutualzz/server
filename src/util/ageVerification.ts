const DIDIT_BASE_URL = "https://verification.didit.me/v3";

export type AgeVerificationStatus = "verified" | "pending" | "failed";

export interface AgeVerificationSession {
  ref: string;
  url: string;
}

export interface AgeVerificationResult {
  status: AgeVerificationStatus;
  userId: string | null;
}

export interface AgeVerificationProvider {
  name: string;
  createSession(userId: string): Promise<AgeVerificationSession>;
  getSessionResult(ref: string): Promise<AgeVerificationResult>;
  deleteSession(ref: string): Promise<void>;
}

const DIDIT_PENDING_STATUSES = new Set([
  "Not Started",
  "In Progress",
  "Awaiting User",
  "Resubmitted",
]);

const toAgeVerificationStatus = (
  diditStatus: string,
): AgeVerificationStatus => {
  if (diditStatus === "Approved") return "verified";
  if (DIDIT_PENDING_STATUSES.has(diditStatus)) return "pending";
  return "failed";
};

const diditRequest = (path: string, init: RequestInit = {}) => {
  const apiKey = process.env.DIDIT_API_KEY;
  if (!apiKey) throw new Error("Didit API key is not configured");

  return fetch(`${DIDIT_BASE_URL}${path}`, {
    ...init,
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
    },
  });
};

export const diditProvider: AgeVerificationProvider = {
  name: "didit",

  async createSession(userId) {
    const workflowId = process.env.DIDIT_WORKFLOW_ID;
    if (!workflowId) throw new Error("Didit workflow ID is not configured");

    const frontendUrl = process.env.FRONTEND_URL?.replace(/\/$/, "") ?? "";

    const response = await diditRequest("/session/", {
      method: "POST",
      body: JSON.stringify({
        workflow_id: workflowId,
        vendor_data: userId,
        callback: `${frontendUrl}/verify-age/done`,
      }),
    });
    if (!response.ok) {
      throw new Error(`Didit create session failed: ${response.status}`);
    }

    const session = (await response.json()) as {
      session_id: string;
      url: string;
    };
    return { ref: session.session_id, url: session.url };
  },

  async getSessionResult(ref) {
    const response = await diditRequest(
      `/session/${encodeURIComponent(ref)}/decision/`,
    );
    if (response.status === 404) return { status: "failed", userId: null };
    if (!response.ok) {
      throw new Error(`Didit decision failed: ${response.status}`);
    }

    const decision = (await response.json()) as {
      status: string;
      vendor_data: string | null;
    };
    return {
      status: toAgeVerificationStatus(decision.status),
      userId: decision.vendor_data,
    };
  },

  async deleteSession(ref) {
    const response = await diditRequest(
      `/session/${encodeURIComponent(ref)}/delete/`,
      { method: "DELETE" },
    );
    if (response.ok || response.status === 404) return;
    throw new Error(`Didit delete session failed: ${response.status}`);
  },
};

export const ageVerificationProvider: AgeVerificationProvider = diditProvider;
