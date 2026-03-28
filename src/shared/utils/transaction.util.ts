import type { Transaction } from "sequelize";

export const isTransactionFinished = (transaction: Transaction): boolean => {
  return Boolean(
    (transaction as Transaction & {
      finished?: "commit" | "rollback";
    }).finished
  );
};
