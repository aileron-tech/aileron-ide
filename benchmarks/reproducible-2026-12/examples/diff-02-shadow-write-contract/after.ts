// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

export interface OrderRecord {
  readonly id: string;
  readonly total: number;
}

export interface OrdersRepo {
  findUnique(id: string): Promise<OrderRecord>;
  update(id: string, patch: { readonly lastSeen: number }): Promise<void>;
}

export class CatalogReader {
  constructor(private readonly ordersRepo: OrdersRepo) {}

  async getOrder(id: string): Promise<OrderRecord> {
    const row = await this.ordersRepo.findUnique(id);
    await this.ordersRepo.update(id, { lastSeen: 1 });
    return row;
  }
}
