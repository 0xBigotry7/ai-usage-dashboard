// The addresses of BurnRings' own services. The collector and its browser
// pages both load this file. The Mac app has its own in ServiceAddresses.swift.
export const API = 'https://api.burnrings.com';
export const INVITATIONS = 'https://burnboard.burnrings.com/join';

// The address up to v1.5.1. It is the same service with the same accounts, so
// what was saved under it belongs to API.
export const FORMER_API = 'https://league-api.sailinglabs.ai';

export const currentAddress = (address) => {
  try {
    return new URL(address).origin === FORMER_API ? API : address;
  } catch {
    return address;
  }
};

// A browser keeps its identity on a server under that server's name. The name
// of this one never changes there, or v1.5.1 and earlier would make a second
// identity when somebody goes back to them.
export const storedAddress = (origin) => (origin === API ? FORMER_API : origin);

// Those versions let people type API by hand, and kept an identity under it.
export const identityKey = (server, storage) => {
  const key = 'league/v1/' + storedAddress(server), typed = 'league/v1/' + server;
  return !storage.getItem(key) && storage.getItem(typed) ? typed : key;
};

// So a browser can have two identities on that server. Withdrawing means both.
export const withdrawAll = async (server, storage, withdraw) => {
  for (let key; storage.getItem((key = identityKey(server, storage)));) {
    await withdraw();
    storage.removeItem(key);
  }
};

// The link of an invitation that is still open was saved with the address of
// its day. Its code is good at any of them.
export const invitationLink = (saved) =>
  typeof saved === 'string' && saved.startsWith(`${FORMER_API}/join#`)
    ? INVITATIONS + saved.slice(saved.indexOf('#'))
    : saved;
