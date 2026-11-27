// The ledger schema this factory writes. Migration NNNN brings a ledger to schema N.
// Bump this when a migration is added, in the same change as the module.

export const CURRENT_SCHEMA = 6;

export function newerSchemaMessage(found) {
  return `This ledger is schema ${found}, which is newer than this factory's schema ${CURRENT_SCHEMA}, so the factory did not start.`;
}

export function olderSchemaMessage(found) {
  return `This ledger is schema ${found}, which is older than this factory's schema ${CURRENT_SCHEMA}, so it was not opened; start the factory to migrate it.`;
}

export function versionUnreadable(file) {
  return `${file} cannot be read, so the factory did not start.`;
}
