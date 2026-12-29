import {api} from './project.js'

// All operations are bound to the current workspace by project.js.
export async function reviewRequest(action, options = {}) {
  const result = await api('grading', {...options, action})
  if (!result || result.error) throw Error(result?.error || '検査基準の処理に失敗しました。')
  return result
}
