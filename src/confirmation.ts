/**
 * Reads the answer to a yes/no question, where an empty answer means no.
 *
 * Returns undefined for any other answer, such as a typo, so that the question is asked again instead of cancelling the release.
 */
export function parseConfirmation(answer: string) {
  const normalized = answer.trim().toLowerCase()
  if (normalized === "y" || normalized === "yes") {
    return true
  }
  if (normalized === "" || normalized === "n" || normalized === "no") {
    return false
  }
  return undefined
}
