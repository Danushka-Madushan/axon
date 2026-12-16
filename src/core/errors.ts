export type WorkspaceErrorCode =
  | 'INVALID_PATH'
  | 'PATH_OUTSIDE_WORKSPACE'
  | 'SYMLINK_NOT_ALLOWED'
  | 'HARDLINK_NOT_ALLOWED'
  | 'SENSITIVE_PATH'
  | 'PROTECTED_PATH'
  | 'PATH_NOT_FOUND'
  | 'INVALID_WORKSPACE_ROOT';

export class WorkspaceError extends Error {
  public readonly code: WorkspaceErrorCode;

  public constructor(code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}