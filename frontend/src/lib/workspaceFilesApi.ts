export interface WorkspaceEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  mime_type: string;
  modified_epoch: number;
}

export interface WorkspaceListResponse {
  root: string;
  path: string;
  items: WorkspaceEntry[];
}

export interface WorkspaceReadResponse {
  path: string;
  name: string;
  size: number;
  content: string;
}

async function wsFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/files/ws${path}`, {
    credentials: "same-origin",
    ...init,
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { detail?: string };
      if (data.detail) detail = data.detail;
    } catch {
      // ignore
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

export const workspaceFilesApi = {
  list: (dir = "") =>
    wsFetch<WorkspaceListResponse>(`/list?path=${encodeURIComponent(dir)}`),
  read: (filePath: string) =>
    wsFetch<WorkspaceReadResponse>(`/read?path=${encodeURIComponent(filePath)}`),
  write: (filePath: string, content: string) =>
    wsFetch<{ ok: boolean; path: string; size: number }>("/write", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: filePath, content }),
    }),
  mkdir: (dirPath: string) =>
    wsFetch<{ ok: boolean; path: string }>("/mkdir", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: dirPath }),
    }),
  rename: (oldPath: string, newPath: string) =>
    wsFetch<{ ok: boolean; old_path: string; new_path: string }>("/rename", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ old_path: oldPath, new_path: newPath }),
    }),
  upload: async (dir: string, file: File) => {
    const form = new FormData();
    form.append("dir", dir);
    form.append("file", file);
    return wsFetch<{ ok: boolean; name: string; path: string; size: number }>("/upload", {
      method: "POST",
      body: form,
    });
  },
  deleteItem: (itemPath: string) =>
    wsFetch<{ deleted: boolean; path: string }>(`/item?path=${encodeURIComponent(itemPath)}`, {
      method: "DELETE",
    }),
  downloadUrl: (itemPath: string) =>
    `/api/files/ws/download?path=${encodeURIComponent(itemPath)}`,
};
