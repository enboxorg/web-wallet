import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DwnPermissionsModule, inspectConnectModule, type DwnPermissionGrant } from '@enbox/agent';
import { assertConnectPermissionRequests, type ConnectPermissionRequest } from '@enbox/connect';
import { getRequestedModuleDefinitionsConflictMessage } from '../module-install';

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

const CHAT_URI = 'https://chat.example/modules/chat/v1';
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
      appName   : 'ChatApp',
      origin    : params.origin ?? 'https://chat.example',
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

  it('validates trusted origins, restricts loopback http when disabled, and checks verified-origin sessions strictly', () => {
    expect(normalizeVerifiedOrigin('https://chat.example/chat')).toBe('https://chat.example');
    expect(normalizeVerifiedOrigin('http://localhost:5173/path')).toBe('http://localhost:5173');
    expect(normalizeVerifiedOrigin('http://localhost:5173/path', { allowLocalHttp: false })).toBeUndefined();
    expect(normalizeVerifiedOrigin('https://chat.example/chat', { allowLocalHttp: false })).toBe('https://chat.example');
    expect(normalizeVerifiedOrigin('http://chat.example')).toBeUndefined();

    expect(isVerifiedOriginSession({
      id        : 's1',
      createdAt : '2026-11-20T00:00:00.000Z',
      expiresAt : '2999-01-01T00:00:00.000Z',
      origin    : 'https://chat.example',
      transport : 'postMessage',
    })).toBe(true);

    // Unverified relay sessions must never count as verified-origin sources.
    expect(isVerifiedOriginSession({
      id        : 's2',
      createdAt : '2026-11-20T00:00:00.000Z',
      expiresAt : '2999-01-01T00:00:00.000Z',
      origin    : 'https://chat.example',
      transport : 'relay',
    })).toBe(false);
  });

  it('plans inheritance from verified-origin sessions while excluding relay, expired, other-origin, and revocation grants', () => {
    const requested = [makePermissionRequest(CHAT_URI, ['Read', 'Write'])];
    const activePermissions: DwnPermissionGrant[] = [
      // Verified session grants for ChatApp (already requested) and Places (extra)
      makeGrant({ id: 'g1', grantee: 'did:jwk:dev-a', module: CHAT_URI, method: 'Read', origin: 'https://chat.example', transport: 'postMessage' }),
      makeGrant({ id: 'g2', grantee: 'did:jwk:dev-a', module: CHAT_URI, method: 'Write', origin: 'https://chat.example', transport: 'postMessage' }),
      makeGrant({ id: 'g3', grantee: 'did:jwk:dev-a', module: PLACES_URI, method: 'Read', origin: 'https://chat.example', transport: 'postMessage' }),
      makeGrant({ id: 'g4', grantee: 'did:jwk:dev-a', module: PLACES_URI, method: 'Write', origin: 'https://chat.example', transport: 'postMessage' }),
      // Legacy unsupported Records.Query & PermissionsModule revocation grants must be filtered out
      makeGrant({ id: 'g-query', grantee: 'did:jwk:dev-a', module: PLACES_URI, method: 'Query', origin: 'https://chat.example', transport: 'postMessage' }),
      makeGrant({ id: 'g-rev', grantee: 'did:jwk:dev-a', module: DwnPermissionsModule.uri, method: 'Write', contextId: 'g3', origin: 'https://chat.example', transport: 'postMessage' }),
      // Relay-transport session spoofing the same origin must be ignored
      makeGrant({ id: 'g-relay', grantee: 'did:jwk:spoof', module: NOTES_URI, method: 'Read', origin: 'https://chat.example', transport: 'relay' }),
      // Expired grant must be ignored
      makeGrant({ id: 'g-expired', grantee: 'did:jwk:old', module: NOTES_URI, method: 'Read', origin: 'https://chat.example', transport: 'postMessage', expiresAt: '2020-01-01T00:00:00.000Z' }),
      // Different origin must be ignored
      makeGrant({ id: 'g-other', grantee: 'did:jwk:other-app', module: NOTES_URI, method: 'Read', origin: 'https://notes.example', transport: 'postMessage' }),
    ];

    const plan = planOriginGrantInheritance({
      verifiedOrigin       : 'https://chat.example',
      activePermissions,
      requestedPermissions : requested,
      now                  : new Date('2026-11-30T00:00:00.000Z'),
    });

    expect(plan.verifiedOrigin).toBe('https://chat.example');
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
      makeGrant({ id: 'gb1', grantee: 'did:jwk:dev-b', module: CHAT_URI, method: 'Read', origin: 'https://chat.example', transport: 'postMessage', createdAt: '2026-11-29T00:00:00.000Z' }),
      // Sibling A already holds Places Read -> needs only Places Write
      makeGrant({ id: 'ga1', grantee: 'did:jwk:dev-a', module: PLACES_URI, method: 'Read', origin: 'https://chat.example', transport: 'postMessage', createdAt: '2026-11-28T00:00:00.000Z' }),
      // Sibling C already holds Places Read + Write -> skipped
      makeGrant({ id: 'gc1', grantee: 'did:jwk:dev-c', module: PLACES_URI, method: 'Read', origin: 'https://chat.example', transport: 'postMessage', createdAt: '2026-11-27T00:00:00.000Z' }),
      makeGrant({ id: 'gc2', grantee: 'did:jwk:dev-c', module: PLACES_URI, method: 'Write', origin: 'https://chat.example', transport: 'postMessage', createdAt: '2026-11-27T00:00:00.000Z' }),
      // Sibling D has ChatApp -> needs full Places Read + Write
      makeGrant({ id: 'gd1', grantee: 'did:jwk:dev-d', module: CHAT_URI, method: 'Read', origin: 'https://chat.example', transport: 'postMessage', createdAt: '2026-11-26T00:00:00.000Z' }),
      // Spoofed relay sibling -> ignored
      makeGrant({ id: 'gr1', grantee: 'did:jwk:relay-dev', module: CHAT_URI, method: 'Read', origin: 'https://chat.example', transport: 'relay', createdAt: '2026-11-25T00:00:00.000Z' }),
    ];

    const plan = planOriginGrantFanOut({
      verifiedOrigin       : 'https://chat.example',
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
      verifiedOrigin       : 'https://chat.example',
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
      verifiedOrigin            : 'https://chat.example',
      approvedSessionTtlSeconds : 604_800,
      primaryDelegateDid        : 'did:jwk:new-device',
      primaryRequest            : {
        appName        : 'ChatApp',
        clientMetadata : { origin: 'https://chat.example' },
      },
      inheritance: {
        verifiedOrigin     : 'https://chat.example',
        sourceSessionCount : 1,
        modules            : [
          {
            moduleUri        : PLACES_URI,
            scopes           : [{ interface: 'Records', method: 'Read', module: PLACES_URI }],
            extendsRequested : false,
          },
          {
            moduleUri        : 'https://removed.example/modules/missing',
            scopes           : [{ interface: 'Records', method: 'Read', module: 'https://removed.example/modules/missing' }],
            extendsRequested : false,
          },
        ],
      },
      fanOut: {
        verifiedOrigin : 'https://chat.example',
        moduleUris     : [NOTES_URI],
        targets        : [
          {
            delegateDid        : 'did:jwk:failing-sibling',
            session            : { id: 's1', createdAt: '2026-11-20T00:00:00Z', expiresAt: '2999-01-01T00:00:00Z', transport: 'postMessage', origin: 'https://chat.example' },
            expiresAt          : '2999-01-01T00:00:00Z',
            permissionRequests : [makePermissionRequest(NOTES_URI, ['Read'])],
          },
          {
            delegateDid        : 'did:jwk:healthy-sibling',
            session            : { id: 's2', createdAt: '2026-11-21T00:00:00Z', expiresAt: '2999-01-01T00:00:00Z', transport: 'postMessage', origin: 'https://chat.example' },
            expiresAt          : '2999-01-01T00:00:00Z',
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
      verifiedRequesterOrigin : 'https://chat.example',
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

  it('strips wallet-managed $keyAgreement and $encryption from installed modules so real SDK validation passes', async () => {
    const installedEncryptedPlaces = {
      ...makeDefinition(PLACES_URI),
      $keyAgreement: { publicKeyJwk: { kty: 'OKP', crv: 'X25519', x: 'root-pub' } },
      structure    : {
        item: {
          $keyAgreement : { publicKeyJwk: { kty: 'OKP', crv: 'X25519', x: 'item-pub' } },
          $encryption   : { rootKeyId: 'enc-1' },
        },
      },
    };
    mocks.fetchModules.mockResolvedValue([
      { uri: PLACES_URI, published: false, definition: installedEncryptedPlaces },
    ]);

    const inspectionResults: string[] = [];
    const inspectionAgent = {
      dwn: {} as any,
      processDwnRequest: vi.fn(async () => ({
        reply: { status: { code: 200, detail: 'OK' }, entries: [] },
      })),
    };

    mocks.executeConnectApproval.mockImplementation(async (params: any) => {
      assertConnectPermissionRequests(params.request.permissionRequests);
      expect(getRequestedModuleDefinitionsConflictMessage(
        params.request.permissionRequests.map((req: ConnectPermissionRequest) => req.moduleDefinition),
      )).toBeUndefined();

      for (const req of params.request.permissionRequests) {
        const inspected = await inspectConnectModule({
          agent      : inspectionAgent as any,
          ownerDid   : 'did:dht:alice',
          definition : req.moduleDefinition,
        });
        inspectionResults.push(inspected.status);
      }

      return { delegateDid: params.request.delegateDid };
    });

    const summary = await applyCrossDeviceGrants({
      agent                     : inspectionAgent as any,
      ownerDid                  : 'did:dht:alice',
      verifiedOrigin            : 'https://chat.example',
      approvedSessionTtlSeconds : 604_800,
      primaryDelegateDid        : 'did:jwk:new-device',
      primaryRequest            : {
        appName        : 'ChatApp',
        clientMetadata : { origin: 'https://chat.example' },
      },
      inheritance: {
        verifiedOrigin     : 'https://chat.example',
        sourceSessionCount : 1,
        modules            : [
          {
            moduleUri        : PLACES_URI,
            scopes           : [{ interface: 'Records', method: 'Read', module: PLACES_URI }],
            extendsRequested : false,
          },
        ],
      },
    });

    expect(summary.inheritedModules).toEqual([PLACES_URI]);
    expect(inspectionResults).toEqual(['install']);
  });

  it('falls back to per-module inheritance when a batched inheritance approval rejects', async () => {
    mocks.executeConnectApproval.mockImplementation(async (params: any) => {
      const requestedUris = params.request.permissionRequests.map(
        (req: ConnectPermissionRequest) => req.moduleDefinition.module,
      );
      if (requestedUris.length > 1 || requestedUris[0] === PLACES_URI) {
        throw new Error('Places module conflict');
      }
      return { delegateDid: params.request.delegateDid };
    });

    const summary = await applyCrossDeviceGrants({
      agent                     : { id: 'agent-1' } as any,
      ownerDid                  : 'did:dht:alice',
      verifiedOrigin            : 'https://chat.example',
      approvedSessionTtlSeconds : 604_800,
      primaryDelegateDid        : 'did:jwk:new-device',
      primaryRequest            : {
        appName        : 'ChatApp',
        clientMetadata : { origin: 'https://chat.example' },
      },
      inheritance: {
        verifiedOrigin     : 'https://chat.example',
        sourceSessionCount : 1,
        modules            : [
          {
            moduleUri        : NOTES_URI,
            scopes           : [{ interface: 'Records', method: 'Read', module: NOTES_URI }],
            extendsRequested : false,
          },
          {
            moduleUri        : PLACES_URI,
            scopes           : [{ interface: 'Records', method: 'Read', module: PLACES_URI }],
            extendsRequested : false,
          },
        ],
      },
    });

    expect(summary.inheritedModules).toEqual([NOTES_URI]);
    expect(mocks.executeConnectApproval).toHaveBeenCalledTimes(3);
  });

  it('uses strict scope allowlist, collapses narrower scopes, and marks extendsRequested', () => {
    const requested = [makePermissionRequest(CHAT_URI, ['Read'])];
    const activePermissions: DwnPermissionGrant[] = [
      // Already requested Read, plus extra Write on ChatApp -> extendsRequested: true
      makeGrant({ id: 'g-chat-write', grantee: 'did:jwk:dev-a', module: CHAT_URI, method: 'Write' }),
      // Narrower path scope on Places in dev-a + module-wide Read in dev-b -> collapse to module-wide
      {
        ...makeGrant({ id: 'g-places-narrow', grantee: 'did:jwk:dev-a', module: PLACES_URI, method: 'Read' }),
        scope: { interface: 'Records', method: 'Read', module: PLACES_URI, modulePath: 'item' },
      } as unknown as DwnPermissionGrant,
      makeGrant({ id: 'g-places-wide', grantee: 'did:jwk:dev-b', module: PLACES_URI, method: 'Read' }),
      // Allowlisted Messages.Read & Modules.Query pass; unsupported Messages.Query dropped
      makeGrant({ id: 'g-msg-read', grantee: 'did:jwk:dev-a', interfaceName: 'Messages', module: NOTES_URI, method: 'Read' }),
      makeGrant({ id: 'g-mod-query', grantee: 'did:jwk:dev-a', interfaceName: 'Modules', module: NOTES_URI, method: 'Query' }),
      makeGrant({ id: 'g-msg-query', grantee: 'did:jwk:dev-a', interfaceName: 'Messages', module: NOTES_URI, method: 'Query' }),
    ];

    const plan = planOriginGrantInheritance({
      verifiedOrigin       : 'https://chat.example',
      activePermissions,
      requestedPermissions : requested,
      now                  : new Date('2026-11-30T00:00:00.000Z'),
    });

    expect(plan.modules).toEqual([
      {
        moduleUri        : CHAT_URI,
        scopes           : [{ interface: 'Records', method: 'Write', module: CHAT_URI }],
        extendsRequested : true,
      },
      {
        moduleUri        : NOTES_URI,
        scopes           : [
          { interface: 'Messages', method: 'Read', module: NOTES_URI },
          { interface: 'Modules', method: 'Query', module: NOTES_URI },
        ],
        extendsRequested : false,
      },
      {
        moduleUri        : PLACES_URI,
        scopes           : [{ interface: 'Records', method: 'Read', module: PLACES_URI }],
        extendsRequested : false,
      },
    ]);
  });

  it('filters covered siblings before applying maxTargets', () => {
    const requested = [makePermissionRequest(PLACES_URI, ['Read'])];
    const activePermissions: DwnPermissionGrant[] = [
      // Newest sibling already holds Places Read -> should NOT consume maxTargets
      makeGrant({ id: 'gc1', grantee: 'did:jwk:dev-newest', module: PLACES_URI, method: 'Read', createdAt: '2026-11-29T00:00:00.000Z' }),
      // Older sibling needs Places Read -> must still be selected with maxTargets: 1
      makeGrant({ id: 'gd1', grantee: 'did:jwk:dev-older', module: CHAT_URI, method: 'Read', createdAt: '2026-11-25T00:00:00.000Z' }),
    ];

    const plan = planOriginGrantFanOut({
      verifiedOrigin       : 'https://chat.example',
      activePermissions,
      requestedPermissions : requested,
      maxTargets           : 1,
      now                  : new Date('2026-11-30T00:00:00.000Z'),
    });

    expect(plan.targets.map((t) => t.delegateDid)).toEqual(['did:jwk:dev-older']);
  });

  it('clamps fan-out TTL to sibling remaining lifetime, forwards approvedModuleOverrides, and bounds fan-out latency', async () => {
    const baseNow = new Date('2026-11-30T00:00:00.000Z');
    const summary = await applyCrossDeviceGrants({
      agent                     : { id: 'agent-1' } as any,
      ownerDid                  : 'did:dht:alice',
      verifiedOrigin            : 'https://chat.example',
      approvedSessionTtlSeconds : 604_800,
      approvedModuleOverrides   : [NOTES_URI, CHAT_URI],
      primaryDelegateDid        : 'did:jwk:new-device',
      primaryRequest            : { appName: 'ChatApp', clientMetadata: { origin: 'https://chat.example' } },
      now                       : baseNow,
      fanOut                    : {
        verifiedOrigin : 'https://chat.example',
        moduleUris     : [NOTES_URI],
        targets        : [
          {
            delegateDid        : 'did:jwk:short-lived',
            session            : { id: 's1', createdAt: '2026-11-29T23:00:00Z', expiresAt: '2026-11-30T00:30:00.000Z', transport: 'postMessage', origin: 'https://chat.example' },
            expiresAt          : '2026-11-30T00:30:00.000Z',
            permissionRequests : [makePermissionRequest(NOTES_URI, ['Read'])],
          },
          {
            delegateDid        : 'did:jwk:already-expired',
            session            : { id: 's2', createdAt: '2026-11-20T00:00:00Z', expiresAt: '2026-11-29T00:00:00.000Z', transport: 'postMessage', origin: 'https://chat.example' },
            expiresAt          : '2026-11-29T00:00:00.000Z',
            permissionRequests : [makePermissionRequest(NOTES_URI, ['Read'])],
          },
        ],
      },
    });

    expect(summary.fanOutSucceeded).toBe(1);
    expect(mocks.executeConnectApproval).toHaveBeenCalledOnce();
    expect(mocks.executeConnectApproval).toHaveBeenCalledWith(expect.objectContaining({
      approvedSessionTtlSeconds : 1_800,
      approvedModuleOverrides   : [NOTES_URI],
      request                   : expect.objectContaining({ delegateDid: 'did:jwk:short-lived' }),
    }));

    // Verify fanOutBudgetMs stops waiting for a stalled sibling promptly.
    let releaseStalled!: () => void;
    mocks.executeConnectApproval.mockImplementationOnce(
      () => new Promise<void>((resolve) => { releaseStalled = resolve; }),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await applyCrossDeviceGrants({
        agent                     : { id: 'agent-1' } as any,
        ownerDid                  : 'did:dht:alice',
        verifiedOrigin            : 'https://chat.example',
        approvedSessionTtlSeconds : 604_800,
        primaryDelegateDid        : 'did:jwk:new-device',
        primaryRequest            : { appName: 'ChatApp', clientMetadata: { origin: 'https://chat.example' } },
        fanOutBudgetMs            : 25,
        fanOut                    : {
          verifiedOrigin : 'https://chat.example',
          moduleUris     : [NOTES_URI],
          targets        : [{
            delegateDid        : 'did:jwk:stalled',
            session            : { id: 's3', createdAt: '2026-11-20T00:00:00Z', expiresAt: '2999-01-01T00:00:00Z', transport: 'postMessage', origin: 'https://chat.example' },
            expiresAt          : '2999-01-01T00:00:00Z',
            permissionRequests : [makePermissionRequest(NOTES_URI, ['Read'])],
          }],
        },
      });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('budget'));
    } finally {
      warnSpy.mockRestore();
      releaseStalled?.();
    }
  });

  it('filters planOriginGrantInheritance by installedModuleUris when provided', () => {
    const requested = [makePermissionRequest(CHAT_URI, ['Read'])];
    const activePermissions: DwnPermissionGrant[] = [
      makeGrant({ id: 'g-places', grantee: 'did:jwk:dev-a', module: PLACES_URI, method: 'Read' }),
      makeGrant({ id: 'g-notes', grantee: 'did:jwk:dev-a', module: NOTES_URI, method: 'Read' }),
    ];

    const filtered = planOriginGrantInheritance({
      verifiedOrigin       : 'https://chat.example',
      activePermissions,
      requestedPermissions : requested,
      installedModuleUris  : new Set([PLACES_URI]),
      now                  : new Date('2026-11-30T00:00:00.000Z'),
    });
    expect(filtered.modules.map((module) => module.moduleUri)).toEqual([PLACES_URI]);

    const noneInstalled = planOriginGrantInheritance({
      verifiedOrigin       : 'https://chat.example',
      activePermissions,
      requestedPermissions : requested,
      installedModuleUris  : new Set(),
      now                  : new Date('2026-11-30T00:00:00.000Z'),
    });
    expect(noneInstalled.modules).toEqual([]);
  });

  it('merges duplicate module requests, deduplicates scopes, and collapses covered narrow scopes in planOriginGrantFanOut', () => {
    const requested: ConnectPermissionRequest[] = [
      {
        moduleDefinition : makeDefinition(PLACES_URI),
        permissionScopes : [
          { interface: 'Records', method: 'Read', module: PLACES_URI, modulePath: 'item' },
          { interface: 'Records', method: 'Write', module: PLACES_URI },
        ],
      },
      {
        moduleDefinition : makeDefinition(PLACES_URI),
        permissionScopes : [
          { interface: 'Records', method: 'Read', module: PLACES_URI },
          { interface: 'Records', method: 'Write', module: PLACES_URI },
        ],
      },
    ];
    const activePermissions: DwnPermissionGrant[] = [
      makeGrant({ id: 'gd1', grantee: 'did:jwk:dev-d', module: CHAT_URI, method: 'Read' }),
    ];

    const plan = planOriginGrantFanOut({
      verifiedOrigin       : 'https://chat.example',
      activePermissions,
      requestedPermissions : requested,
      now                  : new Date('2026-11-30T00:00:00.000Z'),
    });

    expect(plan.targets).toHaveLength(1);
    expect(plan.targets[0].permissionRequests).toHaveLength(1);
    expect(plan.targets[0].permissionRequests[0].moduleDefinition.module).toBe(PLACES_URI);
    expect(plan.targets[0].permissionRequests[0].permissionScopes).toEqual([
      { interface: 'Records', method: 'Write', module: PLACES_URI },
      { interface: 'Records', method: 'Read', module: PLACES_URI },
    ]);
  });
});
