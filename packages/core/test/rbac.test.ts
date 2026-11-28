import { describe, expect, it } from '@jest/globals';
import { can, capabilitiesOf, CAPABILITIES, ROLES, type Capability, type Role } from '../src/rbac';

/**
 * BUILD_SPEC 6.3, copied cell by cell. If someone edits CAPABILITIES, this test says which cell changed.
 *                         admin  operator viewer ingest
 */
const MATRIX: Record<Capability, [boolean, boolean, boolean, boolean]> = {
  'events:send': [true, true, false, true],
  'data:read': [true, true, true, false],
  'endpoints:manage': [true, true, false, false],
  'deliveries:replay': [true, true, false, false],
  'secrets:rotate': [true, false, false, false],
  'admin:manage': [true, false, false, false],
  'agent:run': [true, true, true, false],
  'agent:approve': [true, true, false, false],
};

const cells = (Object.keys(MATRIX) as Capability[]).flatMap((capability) =>
  ROLES.map((role, i) => {
    const expected = MATRIX[capability][i];
    if (expected === undefined) throw new Error(`matrix cell missing: ${capability} / ${role}`);
    return [capability, role, expected] as const;
  }),
);

describe('RBAC matrix (every cell)', () => {
  it.each(cells)('%s by %s -> %s', (capability: Capability, role: Role, expected: boolean) => {
    expect(can(role, capability)).toBe(expected);
  });

  it('covers exactly the capabilities in the spec table', () => {
    expect(Object.keys(CAPABILITIES).sort()).toEqual(Object.keys(MATRIX).sort());
  });
});

describe('capabilitiesOf (sent to the dashboard by GET /v1/me)', () => {
  it('lists exactly the capabilities a role has, in table order', () => {
    expect(capabilitiesOf('viewer')).toEqual(['data:read', 'agent:run']);
    expect(capabilitiesOf('ingest')).toEqual(['events:send']);
    expect(capabilitiesOf('admin')).toEqual(Object.keys(CAPABILITIES));
  });

  it('agrees with can() for every role and capability', () => {
    for (const role of ROLES) {
      for (const capability of Object.keys(CAPABILITIES) as Capability[]) {
        expect(capabilitiesOf(role).includes(capability)).toBe(can(role, capability));
      }
    }
  });
});
