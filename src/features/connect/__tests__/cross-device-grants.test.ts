import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DwnPermissionsModule, type DwnPermissionGrant } from '@enbox/agent';
import type { ConnectPermissionRequest } from '@enbox/connect';

const mocks = vi.hoisted(() => ({
  executeConnectApproval : vi.fn(),
  fetchModules           : vi.fn(),
}));

vi.mock('@enbox/agent', async (importOriginal) => ({
  ...await importOriginal<typeof import('@enbox/agent')>(),
  executeConnectApproval: mocks.executeConnectApproval,
}));

vi.mock('@/enbox/queries/identity-queries', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/enbox/queries/identity-queries')>(),
  fetchModules: mocks.fetchModules,
}));

import {
  applyCrossDeviceGrants,
  isVerifiedOriginSession,
  normalizeVerifiedOrigin,
  planOriginGrantFanOut,
  planOriginGrantInheritance,
} from '../cross-device-grants';

const BRIAND_URI = 'https://briand.app/modules/briand/v1';
const PLACES_URI = 'https://enbox.id/modules/places/v1';
const NOTES_URI = 'https://enbox.id/modules/notes/v1';

function makeDefinition(uri: string) {
  return {
    module    : uri,
    published : false,
    types     : {
      item: {
        schema             : `${uri}/schema/item`,
        dataFormats        : ['application/json'],
        encryptionRequired : true,
      },
    },
    structure : { item: {} },
  };
}

function makePermissionRequest(
  uri: string,
  methods: Array<'Read' | 'Write' | 'Delete'> = ['Read', 'Write'],
): ConnectPermissionRequest {
  return {
    moduleDefinition : makeDefinition(uri),
    permissionScopes : methods.map((method) => ({
      interface : 'Records',
      method,
      module    : uri,
    })),
  };
}

function makeGrant(params: {
  id: string;
  grantee: string;
  module: string;
  method?: string;
  interfaceName?: string;
  origin?: string;
  transport?: 'postMessage' | 'relay';
  expiresAt?: string;
  createdAt?: string;
  contextId?: string;
}): DwnPermissionGrant {
  return {
    id          : params.id,
    grantor     : 'did:dht:alice',
    grantee     : params.grantee,
    dateGranted : params.createdAt ?? '2026-11-20T00:00:00.000Z',
    dateExpires : params.expiresAt ?? '2999-01-01T00:00:00.000Z',
    scope       : {
      interface : params.interfaceName ?? 'Records',
      method    : params.method ?? 'Read',
      module    : params.module,
      ...(params.contextId ? { contextId: params.contextId } : {}),
    },
    connectSession: {
      id        : `session-${params.grantee}`,
      createdAt : params.createdAt ?? '2026-11-20T00:00:00.000Z',
      expiresAt : params.expiresAt ?? '2999-01-01T00:00:00.000Z',
      appName   : 'Briand',
      origin    : params.origin ?? 'https://briand.app',
      transport : params.transport ?? 'postMessage',
    },
    revoke: vi.fn(),
  } as unknown as DwnPermissionGrant;
}

describe('cross-device-grants', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.executeConnectApproval.mockResolvedValue({ delegateDid: 'did:jwk:target' });
    mocks.fetchModules.mockResolvedValue([
      { uri: PLACES_URI, published: false, definition: makeDefinition(PLACES_URI) },
      { uri: NOTES_URI, published: false, definition: makeDefinition(NOTES_URI) },
    ]);
  });

  it('validates trusted origins and verified-origin sessions strictly', () => {
    expect(normalizeVerifiedOrigin('https://briand.app/chat')).toBe('https://briand.app');
    expect(normalizeVerifiedOrigin('http://localhost:5173/path')).toBe('http://localhost:5173');
    expect(normalizeVerifiedOrigin('http://briand.app')).toBeUndefined();

    expect(isVerifiedOriginSession({
      id        : 's1',
      createdAt : '2026-11-20T00:00:00.000Z',
      expiresAt : '2999-01-01T00:00:00.000Z',
      origin    : 'https://briand.app',
      transport : 'postMessage',
    })).toBe(true);

    // Unverified relay sessions must never count as verified-origin sources.
    expect(isVerifiedOriginSession({
      id        : 's2',
      createdAt : '2026-11-20T00:00:00.000Z',
      expiresAt : '2999-01-01T00:00:00.000Z',
      origin    : 'https://briand.app',
      transport : 'relay',
    })).toBe(false);
  });

  it('plans inheritance from verified-origin sessions while excluding relay, expired, other-origin, and revocation grants', () => {
    const requested = [makePermissionRequest(BRIAND_URI, ['Read', 'Write'])];
    const activePermissions: DwnPermissionGrant[] = [
      // Verified session grants for Briand (already requested) and Places (extra)
      makeGrant({ id: 'g1', grantee: 'did:jwk:dev-a', module: BRIAND_URI, method: 'Read', origin: 'https://briand.app', transport: 'postMessage' }),
      makeGrant({ id: 'g2', grantee: 'did:jwk:dev-a', module: BRIAND_URI, method: 'Write', origin: 'https://briand.app', transport: 'postMessage' }),
      makeGrant({ id: 'g3', grantee: 'did:jwk:dev-a', module: PLACES_URI, method: 'Read', origin: 'https://briand.app', transport: 'postMessage' }),
      makeGrant({ id: 'g4', grantee: 'did:jwk:dev-a', module: PLACES_URI, method: 'Write', origin: 'https://briand.app', transport: 'postMessage' }),
      // Legacy unsupported Records.Query & PermissionsModule revocation grants must be filtered out
      makeGrant({ id: 'g-query', grantee: 'did:jwk:dev-a', module: PLACES_URI, method: 'Query', origin: 'https://briand.app', transport: 'postMessage' }),
      makeGrant({ id: 'g-rev', grantee: 'did:jwk:dev-a', module: DwnPermissionsModule.uri, method: 'Write', contextId: 'g3', origin: 'https://briand.app', transport: 'postMessage' }),
      // Relay-transport session spoofing the same origin must be ignored
      makeGrant({ id: 'g-relay', grantee: 'did:jwk:spoof', module: NOTES_URI, method: 'Read', origin: 'https://briand.app', transport: 'relay' }),
      // Expired grant must be ignored
      makeGrant({ id: 'g-expired', grantee: 'did:jwk:old', module: NOTES_URI, method: 'Read', origin: 'https://briand.app', transport: 'postMessage', expiresAt: '2020-01-01T00:00:00.000Z' }),
      // Different origin must be ignored
      makeGrant({ id: 'g-other', grantee: 'did:jwk:other-app', module: NOTES_URI, method: 'Read', origin: 'https://notes.example', transport: 'postMessage' }),
    ];

    const plan = planOriginGrantInheritance({
      verifiedOrigin       : 'https://briand.app',
      activePermissions,
      requestedPermissions : requested,
      now                  : new Date('2026-11-30T00:00:00.000Z'),
    });

    expect(plan.verifiedOrigin).toBe('https://briand.app');
    expect(plan.sourceSessionCount).toBe(1);
    expect(plan.modules).toHaveLength(1);
    expect(plan.modules[0].moduleUri).toBe(PLACES_URI);
    expect(plan.modules[0].scopes).toEqual([
      { interface: 'Records', method: 'Read', module: PLACES_URI },
      { interface: 'Records', method: 'Write', module: PLACES_URI },
    ]);
  });

  it('plans fan-out deltas for active verified-origin siblings and respects exclusions and caps', () => {
    const requested = [makePermissionRequest(PLACES_URI, ['Read', 'Write'])];
    const activePermissions: DwnPermissionGrant[] = [
      // Requesting device B (excluded on refresh)
      makeGrant({ id: 'gb1', grantee: 'did:jwk:dev-b', module: BRIAND_URI, method: 'Read', origin: 'https://briand.app', transport: 'postMessage', createdAt: '2026-11-29T00:00:00.000Z' }),
      // Sibling A already holds Places Read -> needs only Places Write
      makeGrant({ id: 'ga1', grantee: 'did:jwk:dev-a', module: PLACES_URI, method: 'Read', origin: 'https://briand.app', transport: 'postMessage', createdAt: '2026-11-28T00:00:00.000Z' }),
      // Sibling C already holds Places Read + Write -> skipped
      makeGrant({ id: 'gc1', grantee: 'did:jwk:dev-c', module: PLACES_URI, method: 'Read', origin: 'https://briand.app', transport: 'postMessage', createdAt: '2026-11-27T00:00:00.000Z' }),
      makeGrant({ id: 'gc2', grantee: 'did:jwk:dev-c', module: PLACES_URI, method: 'Write', origin: 'https://briand.app', transport: 'postMessage', createdAt: '2026-11-27T00:00:00.000Z' }),
      // Sibling D has Briand -> needs full Places Read + Write
      makeGrant({ id: 'gd1', grantee: 'did:jwk:dev-d', module: BRIAND_URI, method: 'Read', origin: 'https://briand.app', transport: 'postMessage', createdAt: '2026-11-26T00:00:00.000Z' }),
      // Spoofed relay sibling -> ignored
      makeGrant({ id: 'gr1', grantee: 'did:jwk:relay-dev', module: BRIAND_URI, method: 'Read', origin: 'https://briand.app', transport: 'relay', createdAt: '2026-11-25T00:00:00.000Z' }),
    ];

    const plan = planOriginGrantFanOut({
      verifiedOrigin       : 'https://briand.app',
      activePermissions,
      excludeDelegateDid   : 'did:jwk:dev-b',
      requestedPermissions : requested,
      now                  : new Date('2026-11-30T00:00:00.000Z'),
    });

    expect(plan.moduleUris).toEqual([PLACES_URI]);
    expect(plan.targets.map((target) => target.delegateDid)).toEqual(['did:jwk:dev-a', 'did:jwk:dev-d']);
    expect(plan.targets[0].permissionRequests[0].permissionScopes).toEqual([
      { interface: 'Records', method: 'Write', module: PLACES_URI },
    ]);
    expect(plan.targets[1].permissionRequests[0].permissionScopes).toEqual([
      { interface: 'Records', method: 'Read', module: PLACES_URI },
      { interface: 'Records', method: 'Write', module: PLACES_URI },
    ]);

    const capped = planOriginGrantFanOut({
      verifiedOrigin       : 'https://briand.app',
      activePermissions,
      excludeDelegateDid   : 'did:jwk:dev-b',
      requestedPermissions : requested,
      maxTargets           : 1,
      now                  : new Date('2026-11-30T00:00:00.000Z'),
    });
    expect(capped.targets).toHaveLength(1);
    expect(capped.targets[0].delegateDid).toBe('did:jwk:dev-a');
  });

  it('executes inheritance and isolates per-sibling fan-out failures', async () => {
    const onProgress = vi.fn();
    mocks.executeConnectApproval.mockImplementation(async (params: any) => {
      if (params.request.delegateDid === 'did:jwk:failing-sibling') {
        throw new Error('Sibling unreachable');
      }
      return { delegateDid: params.request.delegateDid };
    });

    const summary = await applyCrossDeviceGrants({
      agent                     : { id: 'agent-1' } as any,
      ownerDid                  : 'did:dht:alice',
      verifiedOrigin            : 'https://briand.app',
      approvedSessionTtlSeconds : 604_800,
      primaryDelegateDid        : 'did:jwk:new-device',
      primaryRequest            : {
        appName        : 'Briand',
        clientMetadata : { origin: 'https://briand.app' },
      },
      inheritance: {
        verifiedOrigin     : 'https://briand.app',
        sourceSessionCount : 1,
        modules            : [
          {
            moduleUri : PLACES_URI,
            scopes    : [{ interface: 'Records', method: 'Read', module: PLACES_URI }],
          },
          {
            moduleUri : 'https://removed.example/modules/missing',
            scopes    : [{ interface: 'Records', method: 'Read', module: 'https://removed.example/modules/missing' }],
          },
        ],
      },
      fanOut: {
        verifiedOrigin : 'https://briand.app',
        moduleUris     : [NOTES_URI],
        targets        : [
          {
            delegateDid        : 'did:jwk:failing-sibling',
            session            : { id: 's1', createdAt: '2026-11-20T00:00:00Z', expiresAt: '2999-01-01T00:00:00Z', transport: 'postMessage', origin: 'https://briand.app' },
            permissionRequests : [makePermissionRequest(NOTES_URI, ['Read'])],
          },
          {
            delegateDid        : 'did:jwk:healthy-sibling',
            session            : { id: 's2', createdAt: '2026-11-21T00:00:00Z', expiresAt: '2999-01-01T00:00:00Z', transport: 'postMessage', origin: 'https://briand.app' },
            permissionRequests : [makePermissionRequest(NOTES_URI, ['Read'])],
          },
        ],
      },
      onProgress,
    });

    expect(summary).toEqual({
      inheritedModules : [PLACES_URI],
      fanOutSucceeded  : 1,
      fanOutFailed     : 1,
    });
    expect(mocks.executeConnectApproval).toHaveBeenCalledTimes(3);
    expect(mocks.executeConnectApproval.mock.calls[0][0]).toMatchObject({
      providerDid             : 'did:dht:alice',
      transport               : 'postMessage',
      verifiedRequesterOrigin : 'https://briand.app',
      request                 : expect.objectContaining({
        delegateDid        : 'did:jwk:new-device',
        permissionRequests : [
          expect.objectContaining({
            moduleDefinition : expect.objectContaining({ module: PLACES_URI }),
          }),
        ],
      }),
    });
    expect(onProgress).toHaveBeenCalledWith('Syncing previously approved collections...');
    expect(onProgress).toHaveBeenCalledWith('Updating your other active devices...');
  });
});
