import { expect, it } from "bun:test"

import { parseConfirmation } from "./confirmation"

it("accepts yes in any case", () => {
  expect(["y", "Y", "yes", "YES", " y "].map(parseConfirmation)).toEqual([
    true,
    true,
    true,
    true,
    true,
  ])
})

it("treats no and an empty answer as no", () => {
  expect(["n", "No", "", "  "].map(parseConfirmation)).toEqual([false, false, false, false])
})

it("rejects other answers", () => {
  expect(["yy", "ye", "nn", "yes please", "1"].map(parseConfirmation)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ])
})
