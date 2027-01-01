// The addresses of BurnRings' own services. The collector and its browser
// pages both load this file. The Mac app has its own in ServiceAddresses.swift.
export const API = 'https://api.burnrings.com';
export const INVITATIONS = 'https://burnboard.burnrings.com/join';

// The address up to v1.5.0. It is the same service with the same accounts, so
// what was saved under it belongs to API.
export const FORMER_API = 'https://league-api.sailinglabs.ai';

export const currentAddress = (origin) => (origin === FORMER_API ? API : origin);

// A browser keeps its identity on a server under that server's name. The name
// of this one never changes there, or v1.5.0 and earlier would make a second
// identity when somebody goes back to them.
export const storedAddress = (origin) => (origin === API ? FORMER_API : origin);

// The link of an invitation that is still open was saved with the address of
// its day. Its code is good at any of them.
export const invitationLink = (saved) =>
  typeof saved === 'string' && saved.startsWith(`${FORMER_API}/join#`)
    ? INVITATIONS + saved.slice(saved.indexOf('#'))
    : saved;
