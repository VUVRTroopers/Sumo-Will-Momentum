// Tests firestore.rules in the official Firestore emulator.
// Every "ALLOW" case copies a write or read the game really makes (current code AND the older
// code still cached in some players' browsers); every "DENY" case is an abuse the rules block.
//
// Run from this folder (needs Java 11+ and Node 18+):
//   npm install
//   npm test
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const {
  doc, getDoc, setDoc, updateDoc, deleteDoc, collection, query, where, orderBy, limit, getDocs,
  deleteField, arrayUnion, serverTimestamp, runTransaction, writeBatch,
} = require('firebase/firestore');

const RULES = process.env.RULES_PATH || path.join(__dirname, '..', '..', 'firestore.rules');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

let env;
const results = [];
async function check(name, expect, fn) {
  try {
    await (expect === 'ALLOW' ? assertSucceeds(fn()) : assertFails(fn()));
    results.push({ ok: true, name, expect });
  } catch (e) {
    results.push({ ok: false, name, expect, err: (e && e.message || String(e)).split('\n')[0] });
  }
}
const seed = (fn) => env.withSecurityRulesDisabled(async (ctx) => fn(ctx.firestore()));
const as = (uid, claims) => env.authenticatedContext(uid, claims).firestore();
const google = (uid) => as(uid, { email: `${uid}@gmail.com`, email_verified: true, firebase: { sign_in_provider: 'google.com' } });
const anon = (uid) => as(uid, { firebase: { sign_in_provider: 'anonymous' } });

const entry = (name, extra) => Object.assign({ name, hosho: 100, cosmetics: {}, loadout: ['strike'], hairData: { stage: 1 }, wins: 0, losses: 0, status: 'waiting' }, extra || {});

async function main() {
  env = await initializeTestEnvironment({
    projectId: 'demo-sumo',
    firestore: { rules: fs.readFileSync(RULES, 'utf8'), host: '127.0.0.1', port: 8080 },
  });

  // ============================ USERS ============================
  await env.clearFirestore();
  await seed(async (db) => { await setDoc(doc(db, 'users/bob'), { uid: 'bob', email: 'bob@gmail.com', name: 'BOB' }); });
  await check('users: cloud save (full set) of own profile', 'ALLOW', () =>
    setDoc(doc(google('alice'), 'users/alice'), { stats: {}, career: { hosho_kin: 10 }, uid: 'alice', name: 'ALICE', email: 'alice@gmail.com', lastUpdated: 1 }));
  await check('users: sign-in phone-book merge on own profile', 'ALLOW', () =>
    setDoc(doc(google('alice'), 'users/alice'), { uid: 'alice', email: 'alice@gmail.com', name: 'ALICE' }, { merge: true }));
  await check('users: pull own save', 'ALLOW', () => getDoc(doc(google('alice'), 'users/alice')));
  await check('users: anonymous player saves own profile', 'ALLOW', () => setDoc(doc(anon('guest1'), 'users/guest1'), { stats: {}, uid: 'guest1' }));
  await check("users: read someone else's profile", 'DENY', () => getDoc(doc(anon('mallory'), 'users/bob')));
  await check('users: search profiles by email (old invite lookup)', 'DENY', () =>
    getDocs(query(collection(anon('mallory'), 'users'), where('email', '==', 'bob@gmail.com'), limit(1))));
  await check('users: list every profile', 'DENY', () => getDocs(collection(anon('mallory'), 'users')));
  await check("users: write someone else's profile", 'DENY', () => setDoc(doc(anon('mallory'), 'users/bob'), { career: { hosho_kin: 0 } }));
  await check('users: signed-out read', 'DENY', () => getDoc(doc(env.unauthenticatedContext().firestore(), 'users/bob')));

  // ============================ EMAIL INDEX ============================
  await env.clearFirestore();
  const aliceHash = sha('alice@gmail.com');
  await check('emailIndex: Google user publishes own entry', 'ALLOW', () => setDoc(doc(google('alice'), `emailIndex/${aliceHash}`), { uid: 'alice' }));
  await check('emailIndex: re-publishing own entry (every sign-in)', 'ALLOW', () => setDoc(doc(google('alice'), `emailIndex/${aliceHash}`), { uid: 'alice' }));
  await check('emailIndex: look up an exact address', 'ALLOW', () => getDoc(doc(anon('guest1'), `emailIndex/${aliceHash}`)));
  await check('emailIndex: look up an unknown address', 'ALLOW', () => getDoc(doc(anon('guest1'), `emailIndex/${sha('nobody@gmail.com')}`)));
  await check('emailIndex: list all entries', 'DENY', () => getDocs(collection(anon('mallory'), 'emailIndex')));
  await check("emailIndex: claim someone else's address", 'DENY', () => setDoc(doc(google('mallory'), `emailIndex/${aliceHash}`), { uid: 'mallory' }));
  await check('emailIndex: point own address at another account', 'DENY', () => setDoc(doc(google('alice'), `emailIndex/${aliceHash}`), { uid: 'bob' }));
  await check('emailIndex: anonymous user (no email)', 'DENY', () => setDoc(doc(anon('guest1'), `emailIndex/${sha('guest1@gmail.com')}`), { uid: 'guest1' }));
  await check('emailIndex: unverified email', 'DENY', () =>
    setDoc(doc(as('eve', { email: 'alice@gmail.com', email_verified: false }), `emailIndex/${aliceHash}`), { uid: 'eve' }));
  await check('emailIndex: extra fields', 'DENY', () => setDoc(doc(google('alice'), `emailIndex/${aliceHash}`), { uid: 'alice', email: 'alice@gmail.com' }));
  await check('emailIndex: Google email with capitals', 'ALLOW', () =>
    setDoc(doc(as('carl', { email: 'Carl.X@Gmail.com', email_verified: true }), `emailIndex/${sha('carl.x@gmail.com')}`), { uid: 'carl' }));
  await check("emailIndex: delete someone else's entry", 'DENY', () => deleteDoc(doc(google('mallory'), `emailIndex/${aliceHash}`)));
  await check('emailIndex: delete own entry', 'ALLOW', () => deleteDoc(doc(google('alice'), `emailIndex/${aliceHash}`)));

  // ============================ INVITES ============================
  await env.clearFirestore();
  const invite = { from: 'alice', fromName: 'ALICE', to: 'bob', matchId: 'm1', status: 'pending', createdAt: 1 };
  await check('invites: send as yourself', 'ALLOW', () => setDoc(doc(google('alice'), 'invites/i1'), { ...invite, createdAt: serverTimestamp() }));
  await check('invites: send as someone else', 'DENY', () => setDoc(doc(anon('mallory'), 'invites/i2'), { ...invite, from: 'alice' }));
  await check('invites: recipient listens for pending invites', 'ALLOW', () =>
    getDocs(query(collection(google('bob'), 'invites'), where('to', '==', 'bob'), where('status', '==', 'pending'))));
  await check("invites: list someone else's invites", 'DENY', () =>
    getDocs(query(collection(anon('mallory'), 'invites'), where('to', '==', 'bob'))));
  await check('invites: sender watches own invite', 'ALLOW', () => getDoc(doc(google('alice'), 'invites/i1')));
  await check('invites: stranger reads an invite', 'DENY', () => getDoc(doc(anon('mallory'), 'invites/i1')));
  await check('invites: reading a deleted/missing invite', 'ALLOW', () => getDoc(doc(google('alice'), 'invites/missing')));
  await check('invites: recipient accepts', 'ALLOW', () => updateDoc(doc(google('bob'), 'invites/i1'), { status: 'accepted' }));
  await check('invites: recipient declines', 'ALLOW', () => updateDoc(doc(google('bob'), 'invites/i1'), { status: 'declined' }));
  await check('invites: recipient rewrites the match id', 'DENY', () => updateDoc(doc(google('bob'), 'invites/i1'), { matchId: 'evil' }));
  await check('invites: stranger updates', 'DENY', () => updateDoc(doc(anon('mallory'), 'invites/i1'), { status: 'accepted' }));
  await check('invites: stranger deletes', 'DENY', () => deleteDoc(doc(anon('mallory'), 'invites/i1')));
  await check('invites: sender cancels (delete)', 'ALLOW', () => deleteDoc(doc(google('alice'), 'invites/i1')));

  // ============================ MATCHES ============================
  await env.clearFirestore();
  const lobby = (host, status) => ({ status, hostUID: host, rules: { maxBuild: 4 }, createdAt: 1, hostData: { hosho: 1, playerName: 'H' } });
  const joinData = (uid) => ({ uid, hosho: 5, cosmetics: {}, loadout: ['strike'], playerName: uid.toUpperCase() });
  await check('matches: host creates a lobby', 'ALLOW', () => setDoc(doc(anon('host1'), 'matches/m1'), { ...lobby('host1', 'waiting'), createdAt: serverTimestamp() }));
  await check('matches: host creates a lobby that confirms guests (v2)', 'ALLOW', () => setDoc(doc(anon('host1'), 'matches/m2'), { ...lobby('host1', 'waiting'), v: 2, createdAt: serverTimestamp() }));
  await check('matches: create a lobby for someone else', 'DENY', () => setDoc(doc(anon('mallory'), 'matches/mx'), lobby('host1', 'waiting')));
  await check('matches: list open lobbies (matchmaking)', 'ALLOW', () =>
    getDocs(query(collection(anon('guest1'), 'matches'), where('status', '==', 'waiting'), orderBy('createdAt', 'asc'))));
  await check("matches: find own old lobbies", 'ALLOW', () =>
    getDocs(query(collection(anon('host1'), 'matches'), where('hostUID', '==', 'host1'))));
  const guestDb = anon('guest1');
  await check('matches: guest joins open lobby (transaction)', 'ALLOW', () =>
    runTransaction(guestDb, async (tx) => {
      const ref = doc(guestDb, 'matches/m1');
      const snap = await tx.get(ref);
      if (snap.data().status !== 'waiting') throw new Error('not waiting');
      tx.update(ref, { status: 'playing', joinData: joinData('guest1') });
    }));
  await check('matches: stranger hijacks a match in progress', 'DENY', () =>
    updateDoc(doc(anon('mallory'), 'matches/m1'), { joinData: joinData('mallory') }));
  await check('matches: stranger hijacks while forcing status back to waiting', 'DENY', () =>
    updateDoc(doc(anon('mallory'), 'matches/m1'), { status: 'waiting', joinData: joinData('mallory') }));
  await check('matches: host confirms the guest (hostAck)', 'ALLOW', () => updateDoc(doc(anon('host1'), 'matches/m1'), { hostAck: true }));
  await check('matches: stranger fakes the host confirmation', 'DENY', () => updateDoc(doc(anon('mallory'), 'matches/m1'), { hostAck: true }));
  await check('matches: host sends a move', 'ALLOW', () => updateDoc(doc(anon('host1'), 'matches/m1'), { 'hostData.move': 'strike', 'hostData.moveCardIndex': 0, 'hostData.turn': 1 }));
  await check('matches: guest sends a move', 'ALLOW', () => updateDoc(doc(anon('guest1'), 'matches/m1'), { 'joinData.move': 'h_block', 'joinData.turn': 1, 'joinData.handTypes': ['h_attack'] }));
  await check('matches: guest card cycle (arrayUnion)', 'ALLOW', () =>
    updateDoc(doc(anon('guest1'), 'matches/m1'), { 'joinData.cycleEvents': arrayUnion({ id: 'c1', handIndex: 0, cardType: 'build', time: 1 }) }));
  await check('matches: guest QTE result', 'ALLOW', () => updateDoc(doc(anon('guest1'), 'matches/m1'), { 'joinData.qteResult': true, 'joinData.qteGoldHits': 0, 'joinData.qteTurn': 3 }));
  await check('matches: guest rematch scrub', 'ALLOW', () => updateDoc(doc(anon('guest1'), 'matches/m1'), {
    'joinData.build': null, 'joinData.move': null, 'joinData.moveCardIndex': null, 'joinData.handTypes': null,
    'joinData.cycleEvents': [], 'joinData.cycle': null, 'joinData.turn': -1, 'joinData.qteResult': null, 'joinData.qteTurn': -1 }));
  await check('matches: guest marks disconnected', 'ALLOW', () => updateDoc(doc(anon('guest1'), 'matches/m1'), { status: 'disconnected' }));
  await check('matches: host marks disconnected', 'ALLOW', () => updateDoc(doc(anon('host1'), 'matches/m1'), { status: 'disconnected' }));
  await check('matches: guest takes over as host', 'DENY', () => updateDoc(doc(anon('guest1'), 'matches/m1'), { hostUID: 'guest1' }));
  await check('matches: guest swaps in someone else', 'DENY', () => updateDoc(doc(anon('guest1'), 'matches/m1'), { 'joinData.uid': 'mallory' }));
  await check("matches: host hands the match to someone else", 'DENY', () => updateDoc(doc(anon('host1'), 'matches/m1'), { hostUID: 'mallory' }));
  await check('matches: guest deletes the match', 'DENY', () => deleteDoc(doc(anon('guest1'), 'matches/m1')));
  await check('matches: host deletes old lobby', 'ALLOW', () => deleteDoc(doc(anon('host1'), 'matches/m1')));
  await check('matches: sign-in clean-up deletes own leftover lobby (batch)', 'ALLOW', async () => {
    const hostDb = anon('host1');
    const b = writeBatch(hostDb); b.delete(doc(hostDb, 'matches/m2')); await b.commit();
  });
  await seed(async (db) => { await setDoc(doc(db, 'matches/p1'), lobby('alice', 'private_waiting')); });
  await check('matches: invitee joins private lobby', 'ALLOW', () => updateDoc(doc(google('bob'), 'matches/p1'), { status: 'playing', joinData: joinData('bob') }));
  await check('matches: third player joins a private match already joined', 'DENY', () =>
    updateDoc(doc(anon('mallory'), 'matches/p1'), { status: 'playing', joinData: joinData('mallory') }));
  // Tournament bouts: the host side creates the document with set().
  await check('matches: tournament host side creates bout', 'ALLOW', () => setDoc(doc(anon('host1'), 'matches/basho_T_run1_R0_M0'), lobby('host1', 'waiting')));
  await check('matches: tournament host side re-creates own bout', 'ALLOW', () => setDoc(doc(anon('host1'), 'matches/basho_T_run1_R0_M0'), lobby('host1', 'waiting')));
  await check('matches: tournament guest joins bout', 'ALLOW', () =>
    updateDoc(doc(anon('guest1'), 'matches/basho_T_run1_R0_M0'), { status: 'playing', joinData: joinData('guest1') }));
  await check("matches: overwrite another host's old bout (why bout IDs are now unique per run)", 'DENY', () =>
    setDoc(doc(anon('guest1'), 'matches/basho_T_run1_R0_M0'), lobby('guest1', 'waiting')));
  await check('matches: host resets own old bout for "Play Again" (older game versions reuse IDs)', 'ALLOW', () =>
    setDoc(doc(anon('host1'), 'matches/basho_T_run1_R0_M0'), lobby('host1', 'waiting')));
  await check('matches: unused matchmaking collection', 'DENY', () => setDoc(doc(anon('guest1'), 'matchmaking/x'), { hostUID: 'guest1' }));

  // ============================ TOURNAMENTS ============================
  await env.clearFirestore();
  await check('tournaments: host creates', 'ALLOW', () => setDoc(doc(google('alice'), 'tournaments/T'), {
    name: 'Cup', hostUID: 'alice', passcode: 'abc', status: 'lobby', maxPlayers: 4, createdAt: serverTimestamp(),
    rules: { maxBuild: 4, isCasual: false, cpuFill: true, cpuDiff: 1 }, currentRound: 0, schedule: {},
    players: { alice: entry('ALICE') } }));
  await check('tournaments: create with someone else as host', 'DENY', () => setDoc(doc(anon('mallory'), 'tournaments/T2'), {
    name: 'X', hostUID: 'alice', status: 'lobby', players: {} }));
  await check('tournaments: browse lobbies', 'ALLOW', () =>
    getDocs(query(collection(anon('guest1'), 'tournaments'), where('status', '==', 'lobby'))));
  await check('tournaments: join by passcode query', 'ALLOW', () =>
    getDocs(query(collection(anon('guest1'), 'tournaments'), where('passcode', '==', 'abc'), where('status', '==', 'lobby'), limit(1))));
  const bobDb = google('bob');
  await check('tournaments: join (transaction)', 'ALLOW', () =>
    runTransaction(bobDb, async (tx) => {
      const ref = doc(bobDb, 'tournaments/T');
      await tx.get(ref);
      tx.update(ref, { 'players.bob': entry('BOB') });
    }));
  await check('tournaments: join with pre-loaded wins', 'DENY', () => updateDoc(doc(anon('mallory'), 'tournaments/T'), { 'players.mallory': entry('M', { wins: 5 }) }));
  await check('tournaments: join AND make yourself host', 'DENY', () =>
    updateDoc(doc(anon('mallory'), 'tournaments/T'), { 'players.mallory': entry('M'), hostUID: 'mallory' }));
  await check('tournaments: join AND rename the tournament', 'DENY', () =>
    updateDoc(doc(anon('mallory'), 'tournaments/T'), { 'players.mallory': entry('M'), name: 'pwned' }));
  await check("tournaments: join AND kick another player", 'DENY', () =>
    updateDoc(doc(anon('mallory'), 'tournaments/T'), { 'players.mallory': entry('M'), 'players.bob': deleteField() }));
  await check('tournaments: host changes settings', 'ALLOW', () =>
    updateDoc(doc(google('alice'), 'tournaments/T'), { maxPlayers: 6, rules: { maxBuild: 3, isCasual: true, isBlitz: false, cpuFill: true, cpuDiff: 2 } }));
  await check('tournaments: player changes settings', 'DENY', () => updateDoc(doc(google('bob'), 'tournaments/T'), { maxPlayers: 99 }));
  await check('tournaments: player leaves lobby', 'ALLOW', () => updateDoc(doc(google('bob'), 'tournaments/T'), { 'players.bob': deleteField() }));
  await check('tournaments: carol joins', 'ALLOW', () => updateDoc(doc(anon('carol'), 'tournaments/T'), { 'players.carol': entry('CAROL') }));
  await check('tournaments: bob joins again', 'ALLOW', () => updateDoc(doc(google('bob'), 'tournaments/T'), { 'players.bob': entry('BOB') }));
  await check('tournaments: dave joins', 'ALLOW', () => updateDoc(doc(anon('dave'), 'tournaments/T'), { 'players.dave': entry('DAVE') }));
  const schedule = {
    0: [{ p1: 'alice', p2: 'bob', winner: null, matchId: 'basho_T_r_R0_M0' }, { p1: 'carol', p2: 'cpu_1', winner: null, matchId: 'basho_T_r_R0_M1' }, { p1: 'dave', p2: 'cpu_2', winner: null, matchId: 'basho_T_r_R0_M2' }],
    1: [{ p1: 'alice', p2: 'carol', winner: null, matchId: 'basho_T_r_R1_M0' }, { p1: 'bob', p2: 'cpu_2', winner: null, matchId: 'basho_T_r_R1_M1' }, { p1: 'cpu_1', p2: 'dave', winner: null, matchId: 'basho_T_r_R1_M2' }],
  };
  await check('tournaments: host starts', 'ALLOW', () => updateDoc(doc(google('alice'), 'tournaments/T'), {
    players: { alice: entry('ALICE'), bob: entry('BOB'), carol: entry('CAROL'), dave: entry('DAVE'),
      cpu_1: entry('CPU1', { isCPU: true }), cpu_2: entry('CPU2', { isCPU: true }) },
    status: 'playing', schedule, currentRound: 0, rules: { maxBuild: 3, cpuFill: true, cpuDiff: 2, equalizeBuilds: false } }));
  await check('tournaments: join after it started', 'DENY', () => updateDoc(doc(anon('mallory'), 'tournaments/T'), { 'players.mallory': entry('M') }));
  await check('tournaments: outsider reports a result', 'DENY', () => updateDoc(doc(anon('mallory'), 'tournaments/T'), { 'schedule.0': [] }));
  const s1 = JSON.parse(JSON.stringify(schedule)); s1[0][0].winner = 'bob';
  const bobDb2 = google('bob');
  await check('tournaments: winner reports bout (transaction)', 'ALLOW', () =>
    runTransaction(bobDb2, async (tx) => {
      const ref = doc(bobDb2, 'tournaments/T');
      await tx.get(ref);
      tx.update(ref, { schedule: s1, 'players.bob.wins': 1, 'players.alice.losses': 1 });
    }));
  const s2 = JSON.parse(JSON.stringify(s1)); s2[0][1].winner = 'cpu_1';
  await check('tournaments: player reports own CPU bout', 'ALLOW', () =>
    updateDoc(doc(anon('carol'), 'tournaments/T'), { schedule: s2, 'players.cpu_1.wins': 1, 'players.carol.losses': 1 }));
  await check('tournaments: participant makes themselves host', 'DENY', () => updateDoc(doc(anon('carol'), 'tournaments/T'), { hostUID: 'carol' }));
  await check('tournaments: participant changes the rules', 'DENY', () => updateDoc(doc(anon('carol'), 'tournaments/T'), { rules: { maxBuild: 4 } }));
  await check('tournaments: participant renames the tournament', 'DENY', () => updateDoc(doc(anon('carol'), 'tournaments/T'), { name: 'x' }));
  await check('tournaments: participant edits 3 players at once', 'DENY', () =>
    updateDoc(doc(anon('carol'), 'tournaments/T'), { 'players.carol.wins': 9, 'players.alice.wins': 5, 'players.dave.wins': 5 }));
  await check('tournaments: participant adds a player mid-tournament', 'DENY', () =>
    updateDoc(doc(anon('carol'), 'tournaments/T'), { 'players.ghost': entry('G') }));
  await check('tournaments: participant skips two rounds', 'DENY', () => updateDoc(doc(anon('carol'), 'tournaments/T'), { currentRound: 2 }));
  await check('tournaments: participant sets an unknown status', 'DENY', () => updateDoc(doc(anon('carol'), 'tournaments/T'), { status: 'lobby' }));
  // Dave withdraws mid-tournament (new code) -> another player settles his bout vs CPU.
  await check("tournaments: withdraw flag on someone else (outsider)", 'DENY', () =>
    updateDoc(doc(anon('mallory'), 'tournaments/T'), { 'players.dave.left': true, 'players.dave.status': 'left' }));
  await check('tournaments: withdraw flag that also changes own record', 'DENY', () =>
    updateDoc(doc(anon('dave'), 'tournaments/T'), { 'players.dave.left': true, 'players.dave.status': 'left', 'players.dave.name': 'x', 'players.dave.hosho': 1, 'players.carol.name': 'y', 'players.alice.name': 'z' }));
  await check('tournaments: withdraw flag mid-tournament', 'ALLOW', () =>
    updateDoc(doc(anon('dave'), 'tournaments/T'), { 'players.dave.left': true, 'players.dave.status': 'left' }));
  const s3 = JSON.parse(JSON.stringify(s2)); s3[0][2].winner = 'cpu_2';
  await check('tournaments: another player settles a departed player\'s bout + advances round', 'ALLOW', () =>
    updateDoc(doc(google('alice'), 'tournaments/T'), { schedule: s3, 'players.cpu_2.wins': 1, 'players.dave.losses': 1, currentRound: 1 }));
  // Older cached code leaves mid-tournament by deleting its entry.
  await check('tournaments: old client leaves mid-tournament (delete own entry)', 'ALLOW', () =>
    updateDoc(doc(google('bob'), 'tournaments/T'), { 'players.bob': deleteField() }));
  await check("tournaments: delete someone else's entry", 'DENY', () =>
    updateDoc(doc(anon('carol'), 'tournaments/T'), { 'players.alice': deleteField() }));
  const s4 = JSON.parse(JSON.stringify(s3));
  s4[1][0].winner = 'alice'; s4[1][1].winner = 'cpu_2'; s4[1][2].winner = 'cpu_1';
  await check('tournaments: final result finishes the tournament', 'ALLOW', () =>
    updateDoc(doc(google('alice'), 'tournaments/T'), { schedule: s4, 'players.alice.wins': 1, 'players.carol.losses': 1, status: 'finished' }));
  await check('tournaments: player leaves after the results', 'ALLOW', () => updateDoc(doc(anon('carol'), 'tournaments/T'), { 'players.carol': deleteField() }));
  await check('tournaments: non-host "Play Again" (outsider)', 'DENY', () => updateDoc(doc(anon('mallory'), 'tournaments/T'), { status: 'lobby', schedule: {} }));
  await check('tournaments: non-host "Play Again" (participant)', 'DENY', () => updateDoc(doc(anon('dave'), 'tournaments/T'), { status: 'lobby' }));
  await check('tournaments: host "Play Again" (reset + drop withdrawn)', 'ALLOW', () =>
    updateDoc(doc(google('alice'), 'tournaments/T'), { status: 'lobby', schedule: {}, currentRound: 0,
      'players.alice.wins': 0, 'players.alice.losses': 0, 'players.alice.status': 'waiting', 'players.dave': deleteField() }));
  await check('tournaments: non-host disband', 'DENY', () => deleteDoc(doc(anon('mallory'), 'tournaments/T')));
  await check('tournaments: host disbands', 'ALLOW', () => deleteDoc(doc(google('alice'), 'tournaments/T')));

  await env.cleanup();
  const failed = results.filter((r) => !r.ok);
  results.forEach((r) => console.log(`${r.ok ? 'PASS' : 'FAIL'}  [${r.expect}] ${r.name}${r.ok ? '' : '  -> ' + r.err}`));
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
