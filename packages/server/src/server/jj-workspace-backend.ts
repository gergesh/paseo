import type { WorkspaceBackend } from "./workspace-backend.js";

export function createJjWorkspaceBackend(): WorkspaceBackend {
  return {
    kind: "jj",
    create() {
      throw new Error("not implemented: JjWorkspaceBackend.create (Task 4)");
    },
    remove() {
      throw new Error("not implemented: JjWorkspaceBackend.remove (Task 4)");
    },
  };
}
