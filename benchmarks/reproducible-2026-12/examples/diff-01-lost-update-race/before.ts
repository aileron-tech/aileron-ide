// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

export interface AccountRecord {
  readonly id: string;
  readonly balance: number;
}

export interface AccountsRepo {
  begin(): Promise<void>;
  findUnique(accountId: string): Promise<AccountRecord>;
  update(accountId: string, patch: { readonly balance: number }): Promise<void>;
  commit(): Promise<void>;
}

export async function creditAccount(
  accountsRepo: AccountsRepo,
  accountId: string,
  delta: number,
): Promise<AccountRecord> {
  await accountsRepo.begin();
  const row = await accountsRepo.findUnique(accountId);
  await accountsRepo.update(accountId, { balance: row.balance + delta });
  await accountsRepo.commit();
  return row;
}
