// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { describe, expect, test } from "bun:test";
import { creditAccount, type AccountsRepo } from "./after.ts";

describe("creditAccount (single-threaded unit test passes on buggy patch)", () => {
  test("updates account balance", async () => {
    let balance = 100;
    const repo: AccountsRepo = {
      async begin() {},
      async findUnique(id) {
        return { id, balance };
      },
      async update(_id, patch) {
        balance = patch.balance;
      },
      async commit() {},
    };
    const previous = await creditAccount(repo, "acct-1", 25);
    expect(previous.balance).toBe(100);
    expect(balance).toBe(125);
  });
});
