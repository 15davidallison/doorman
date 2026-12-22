// Server-side entry point. Framework adapters, storage and browser code have their own entry points
// (doorman/hono, doorman/dynamo, doorman/client, doorman/react) so an app only loads what it uses.

export { CodeProviderError, type CodeProvider, fixedCode, twilioVerify, type TwilioVerifyOptions } from "./codes.ts";
export {
  ADMIN_ROLE,
  type CheckResult,
  type ConsentNotice,
  createDoorman,
  type Doorman,
  DoormanError,
  type DoormanOptions,
  type ManagedRole,
  PAIR_PERMISSION,
  type PairingStatus,
  type PermissionCatalog,
  type Principal,
  type PrincipalKind,
  publicPrincipal,
  ROLES_EDIT_PERMISSION,
  ROLES_VIEW_PERMISSION,
  type RoleMap,
  type Session,
  type SessionTimes,
  type SignInContext,
  type SignInError,
  type SignInWithResult,
  type StartResult,
  TEAM_PERMISSION,
  type TeamMember,
} from "./doorman.ts";
export { maskPhone, type PhoneParser, usPhone } from "./phone.ts";
export { type Item, MemoryStore, type Store } from "./store.ts";
