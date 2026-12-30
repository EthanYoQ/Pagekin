import path from 'node:path'
import { projectDirectoryName } from '../../src/shared/project-file-name'
export { sanitizeProjectName } from '../../src/shared/project-file-name'

export function resolveProjectDir(parentPath: string, projectName: string): string {
  return path.join(parentPath, projectDirectoryName(projectName))
}
