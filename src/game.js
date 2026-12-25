'use strict';
const { randomBytes, randomInt, createHash } = require('node:crypto');

const PHASES = [
  {
    name: 'Kelime Anlat',
    icon: '💬',
    rule: 'Kelimeyi ve içindeki sözcükleri kullanmadan serbest cümlelerle anlat.',
  },
  { name: 'Tek Kelime', icon: '☝️', rule: 'Sadece tek bir kelime söyleyerek anlat.' },
  { name: 'Sessiz Sinema', icon: '🎭', rule: 'Hiç konuşmadan, sadece jest ve mimiklerle anlat.' },
  { name: 'Ses ile Anlat', icon: '🎵', rule: 'Kelime kullanmadan, sadece sesler çıkararak anlat.' },
];
const AVATARS = [
  'fox',
  'bear',
  'frog',
  'cat',
  'panda',
  'koala',
  'owl',
  'octopus',
  'rabbit',
  'raccoon',
  'capybara',
  'penguin',
  'tiger',
  'sheep',
  'dog',
];
const LEGACY_AVATARS = ['🦊', '🐻', '🐸', '🐱', '🐼', '🐨', '🦉', '🐙'];
function normalizeAvatar(avatar) {
  return AVATARS.includes(avatar) ? avatar : AVATARS[LEGACY_AVATARS.indexOf(avatar)] || AVATARS[0];
}
const LIMITS = {
  players: 32,
  rooms: 100,
  // A closed screen or tab never costs a seat in a running game. Only empty lobby seats expire.
  idleSeatMs: 600000,
  abandonedRoomMs: 7200000,
  autoResumeMs: 30000,
  roomTtlMs: 21600000,
  reviewMs: 5000,
};
const other = (team) => (team === 'red' ? 'blue' : 'red');
const id = () => randomBytes(16).toString('hex');
const hash = (token) => createHash('sha256').update(token).digest('hex');
class GameError extends Error {
  constructor(message, code = 'INVALID') {
    super(message);
    this.code = code;
  }
}
function requireThat(condition, message, code) {
  if (!condition) throw new GameError(message, code);
}
function text(value, min, max, label) {
  requireThat(typeof value === 'string', `${label} metin olmalı.`);
  const cleaned = value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  requireThat(
    cleaned.length >= min && cleaned.length <= max && !/[\p{Cc}\p{Cf}<>]/u.test(cleaned),
    `${label} ${min}–${max} karakter olmalı; görünmez işaret veya < > içeremez.`,
  );
  return cleaned;
}
function integer(value, min, max, label) {
  requireThat(
    Number.isInteger(value) && value >= min && value <= max,
    `${label} ${min}–${max} arasında tam sayı olmalı.`,
  );
  return value;
}
function shuffle(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/** Server-authoritative rules. Clock injection makes deadline boundaries reproducible. */
class GameStore {
  constructor({ now = Date.now } = {}) {
    this.rooms = new Map();
    this.now = now;
  }
  player(room, playerId) {
    return room.players.find((p) => p.id === playerId);
  }
  connected(room, team) {
    return room.players.filter((p) => p.connected && (!team || p.team === team));
  }
  /** Seats count even while a phone is locked: the person is usually still at the table. */
  enough(room) {
    return ['red', 'blue'].every((team) => room.players.filter((p) => p.team === team).length >= 2);
  }
  narratorConnected(room) {
    return !!this.player(room, room.game?.describerId)?.connected;
  }
  touch(room) {
    room.version++;
    room.updatedAt = this.now();
  }
  makePlayer(nickname, team, avatar) {
    const token = randomBytes(32).toString('hex');
    return {
      token,
      player: {
        id: id(),
        tokenHash: hash(token),
        nickname: text(nickname, 2, 20, 'Takma ad'),
        team,
        avatar: normalizeAvatar(avatar),
        connected: true,
        disconnectedAt: null,
        words: [],
        submitted: false,
        joinedAt: this.now(),
      },
    };
  }
  /** Drop the longest-abandoned room so forgotten rooms cannot block new ones. */
  evictAbandoned() {
    const lastSeen = (room) => Math.max(...room.players.map((p) => p.disconnectedAt ?? 0));
    const [oldest] = [...this.rooms.values()]
      .filter(
        (room) => !this.connected(room).length && this.now() - lastSeen(room) >= LIMITS.idleSeatMs,
      )
      .sort((a, b) => lastSeen(a) - lastSeen(b));
    if (oldest) this.rooms.delete(oldest.code);
  }
  create({ nickname, avatar } = {}) {
    if (this.rooms.size >= LIMITS.rooms) this.evictAbandoned();
    requireThat(
      this.rooms.size < LIMITS.rooms,
      'Şu an çok fazla oda var. Biraz sonra tekrar dene.',
      'CAPACITY',
    );
    const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let code;
    do {
      code = Array.from({ length: 6 }, () => chars[randomInt(chars.length)]).join('');
    } while (this.rooms.has(code));
    const { token, player } = this.makePlayer(nickname, 'red', avatar);
    const room = {
      code,
      adminId: player.id,
      hostId: null, // Set while a stand-in runs the room for a disconnected admin.
      players: [player],
      settings: { wordsPerPlayer: 5, turnDuration: 60 },
      wordsVersion: 1,
      status: 'lobby',
      game: null,
      version: 1,
      updatedAt: this.now(),
      notice: 'Arkadaşlarını davet et. Her takımda en az iki kişi olmalı.',
    };
    this.rooms.set(code, room);
    return { room, player, token };
  }
  join({ roomCode, nickname, team, avatar } = {}) {
    requireThat(typeof roomCode === 'string', 'Oda kodunu yaz.');
    const room = this.rooms.get(roomCode.trim().toUpperCase());
    requireThat(room, 'Oda bulunamadı veya süresi doldu.', 'ROOM_GONE');
    requireThat(room.players.length < LIMITS.players, `Oda en fazla ${LIMITS.players} kişi alır.`);
    requireThat(['red', 'blue'].includes(team), 'Bir takım seç.');
    const result = this.makePlayer(nickname, team, avatar);
    const namesake = room.players.find(
      (p) => p.nickname.toLocaleLowerCase('tr') === result.player.nickname.toLocaleLowerCase('tr'),
    );
    requireThat(
      !namesake,
      namesake?.connected === false
        ? 'Bu takma ad kullanılıyor ama bağlantısı kopuk. Oyunu ilk açtığın tarayıcıdan dön veya başka bir adla katıl.'
        : 'Bu takma ad kullanılıyor. Başka bir ad seç.',
    );
    room.players.push(result.player);
    this.arrive(room, result.player);
    this.touch(room);
    return { room, ...result };
  }
  resume({ roomCode, token } = {}) {
    requireThat(
      typeof roomCode === 'string' && typeof token === 'string' && /^[a-f0-9]{64}$/.test(token),
      'Geri dönüş bilgisi geçersiz.',
      'SESSION_GONE',
    );
    const room = this.rooms.get(roomCode);
    requireThat(room, 'Oda kapanmış. Yeni bir oda oluşturabilirsin.', 'ROOM_GONE');
    const player = room.players.find((p) => p.tokenHash === hash(token));
    requireThat(player, 'Oturumun sona ermiş veya odadan çıkarılmışsın.', 'SESSION_GONE');
    player.connected = true;
    player.disconnectedAt = null;
    if (room.hostId === player.id) {
      room.adminId = player.id;
      room.hostId = null;
      if (room.status === 'lobby') room.notice = `${player.nickname} geri döndü.`;
    } else if (!this.player(room, room.adminId)?.connected) this.standIn(room, player);
    this.arrive(room, player);
    this.touch(room);
    return { room, player, token };
  }
  /** Give an unattended turn a narrator and continue a game that only waited for this player. */
  arrive(room, player) {
    const g = room.game;
    if (!g || room.status !== 'paused') return;
    if (!g.describerId && player.team === g.team) {
      g.describerId = this.chooseDescriber(room, g.team);
      if (this.enough(room)) this.proceed(room);
    } else if (g.describerId === player.id) {
      const brief = g.waiting?.from === 'ready' || this.now() <= g.waiting?.until;
      if (brief && this.enough(room)) this.proceed(room);
      else room.notice = `${player.nickname} geri döndü. Hazır olunca devam edin.`;
    }
  }
  /** Leave the paused state without changing the card, the narrator or the remaining time. */
  proceed(room) {
    const g = room.game;
    g.waiting = null;
    if (g.remainingMs <= 0) this.nextTurn(room);
    else if (!g.currentId) {
      room.status = 'ready';
      room.notice = 'Anlatıcı hazır olduğunda başlayabilir.';
    } else {
      room.status = 'countdown';
      g.countdownEnd = this.now() + 3000;
    }
  }
  remaining(room) {
    const g = room.game;
    return g ? Math.max(0, g.deadline === null ? g.remainingMs : g.deadline - this.now()) : 0;
  }
  freeze(room) {
    if (!room.game) return;
    room.game.remainingMs = this.remaining(room);
    room.game.deadline = null;
    room.game.countdownEnd = null;
  }
  /** `waiting` marks a pause caused by a lost connection, not by a decision of the admin. */
  pause(room, reason, waiting = false) {
    if (!room.game || ['lobby', 'finished', 'transition', 'challenge'].includes(room.status))
      return;
    this.freeze(room);
    if (!waiting) room.game.waiting = null;
    else if (room.status !== 'paused')
      room.game.waiting = { from: room.status, until: this.now() + LIMITS.autoResumeMs };
    room.status = 'paused';
    room.notice = reason;
  }
  disconnect(room, playerId) {
    const p = this.player(room, playerId);
    if (!p || !p.connected) return;
    p.connected = false;
    p.disconnectedAt = this.now();
    if (room.adminId === p.id) this.standIn(room, this.connected(room)[0]);
    if (room.game?.describerId === p.id)
      this.pause(
        room,
        `${p.nickname} bağlantısını kaybetti. Süre durdu; dönünce kaldığınız yerden devam edersiniz.`,
        true,
      );
    this.touch(room);
  }
  /** Temporary admin: the original one takes the role back on return. */
  standIn(room, player) {
    if (!player) return;
    room.hostId ??= room.adminId;
    room.adminId = player.id;
    if (room.status === 'lobby')
      room.notice = `Yönetici dönene kadar odayı ${player.nickname} yönetiyor.`;
  }
  transferAdmin(room) {
    const next = this.connected(room)[0] || room.players[0];
    if (next) {
      room.adminId = next.id;
      room.notice = `${next.nickname} artık oda yöneticisi.`;
    }
  }
  remove(room, playerId) {
    const p = this.player(room, playerId);
    if (!p) return;
    const wasDescriber = room.game?.describerId === p.id;
    if (room.game?.lastDescriber[p.team] === p.id) {
      // Step the rotation back so the next teammate in line is not skipped.
      const roster = room.players.filter((q) => q.team === p.team);
      room.game.lastDescriber[p.team] = roster[roster.indexOf(p) - 1]?.id ?? null;
    }
    room.players = room.players.filter((p) => p.id !== playerId);
    if (room.hostId === playerId) room.hostId = null;
    if (room.adminId === playerId) this.transferAdmin(room);
    if (room.hostId === room.adminId) room.hostId = null;
    if (wasDescriber && room.game && !['transition', 'finished'].includes(room.status)) {
      // Settle a pending review before its narrator leaves; no unresolved references.
      if (room.game.challenge) this.resolveChallenge(room, false);
      if (!['transition', 'finished'].includes(room.status)) {
        this.freeze(room);
        this.nextTurn(room);
        room.status = 'paused';
        room.notice = 'Anlatıcı ayrıldı. Yeni sıra hazır; yönetici devam ettirebilir.';
      }
    }
    if (room.game && !this.enough(room))
      this.pause(
        room,
        'Her takımda en az iki oyuncu gerekiyor. Oda koduyla yeni biri katılabilir veya lobiye dönebilirsiniz.',
      );
    this.touch(room);
    if (!room.players.length) this.rooms.delete(room.code);
  }
  chooseDescriber(room, team) {
    const roster = room.players.filter((p) => p.team === team);
    const previous = roster.findIndex((p) => p.id === room.game.lastDescriber[team]);
    for (let step = 1; step <= roster.length; step++) {
      const p = roster[(previous + step) % roster.length];
      if (p.connected) {
        room.game.lastDescriber[team] = p.id;
        return p.id;
      }
    }
    return null;
  }
  nextTurn(room) {
    const g = room.game;
    g.remainingMs = room.settings.turnDuration * 1000;
    this.seatDescriber(room, other(g.team));
  }
  /** Return the open card to the pool and hand the current clock to a new narrator. */
  seatDescriber(room, team) {
    const g = room.game;
    const oldCardId = g.currentId;
    g.team = team;
    g.describerId = this.chooseDescriber(room, team);
    g.pool = shuffle(g.pool);
    if (g.pool.length > 1 && g.pool[0] === oldCardId)
      [g.pool[0], g.pool[1]] = [g.pool[1], g.pool[0]];
    g.currentId = null;
    g.reviewedCards = [];
    g.turnId = id();
    g.deadline = null;
    g.countdownEnd = null;
    g.waiting = null;
    room.status = this.enough(room) && g.describerId ? 'ready' : 'paused';
    room.notice =
      room.status === 'ready'
        ? 'Yeni anlatıcı hazır olduğunda başlayabilir.'
        : g.describerId
          ? 'Devam etmek için her takımda en az iki oyuncu olmalı.'
          : 'Sıradaki takımdan bağlı kimse yok. İlk dönen oyuncu anlatıcı olacak.';
  }
  finishPhase(room) {
    this.freeze(room);
    const g = room.game;
    g.currentId = null;
    room.status = g.phase === 4 ? 'finished' : 'transition';
    room.notice =
      g.phase === 4
        ? 'Dört aşama tamamlandı!'
        : 'Fanus boşaldı. Aynı kelimeler yeni kuralla geri geliyor.';
  }
  draw(room) {
    room.game.currentId = room.game.pool[0] || null;
  }
  score(room, valid) {
    const g = room.game;
    const cardId = g.currentId;
    requireThat(cardId && g.pool.includes(cardId), 'Bu kelime zaten işlendi.', 'STALE');
    g.pool.splice(g.pool.indexOf(cardId), 1);
    if (valid) {
      g.scores[g.team]++;
      g.phaseScores[g.phase - 1][g.team]++;
    } else g.invalid[g.phase - 1]++;
    g.lastResult = {
      cardId,
      valid,
      at: this.now(),
      team: g.team,
      phase: g.phase,
      turnId: g.turnId,
      describerId: g.describerId,
      reviewed: !valid || g.reviewedCards.includes(cardId),
    };
    if (!g.pool.length) this.finishPhase(room);
    else this.draw(room);
  }
  resolveChallenge(room, invalid) {
    const g = room.game;
    const c = g.challenge;
    requireThat(c, 'Bekleyen itiraz yok.');
    g.challenge = null;
    if (c.target === 'last') {
      if (invalid) {
        g.scores[c.team]--;
        g.phaseScores[g.phase - 1][c.team]--;
        g.invalid[g.phase - 1]++;
        g.lastResult.valid = false;
      }
      g.lastResult.reviewed = true;
    } else {
      g.reviewedCards.push(c.cardId);
      if (invalid) this.score(room, false);
    }
    if (!g.pool.length) this.finishPhase(room);
    else {
      g.waiting = null;
      room.status = 'paused';
      room.notice = invalid
        ? 'İhlal kabul edildi. Kelime puansız çıkarıldı; devam etmeye hazır.'
        : 'İtiraz reddedildi. Aynı kelime ve kalan süreyle devam edilecek.';
    }
  }
  /** Validate and apply one command; per-card and per-turn IDs reject stale clicks. */
  act(room, playerId, type, data = {}) {
    requireThat(data && typeof data === 'object' && !Array.isArray(data), 'İstek biçimi geçersiz.');
    this.tickRoom(room);
    requireThat(this.rooms.get(room.code) === room, 'Oda kapanmış.', 'ROOM_GONE');
    const p = this.player(room, playerId);
    requireThat(p?.connected, 'Önce odaya yeniden bağlan.', 'SESSION_GONE');
    const admin = () =>
      requireThat(room.adminId === p.id, 'Bu işlem yalnızca oda yöneticisine açık.', 'FORBIDDEN');
    const lobby = () =>
      requireThat(room.status === 'lobby', 'Bu işlem yalnızca lobide yapılabilir.');
    const g = room.game;
    switch (type) {
      case 'save-words': {
        lobby();
        requireThat(
          data.wordsVersion === room.wordsVersion,
          'Kelime adedi değişti. Güncel alanları kontrol et.',
          'SETTINGS_CHANGED',
        );
        requireThat(
          Array.isArray(data.words) && data.words.length === room.settings.wordsPerPlayer,
          'Kelime sayısını kontrol et.',
        );
        const words = data.words.map((w) => text(w, 0, 40, 'Kelime'));
        requireThat(typeof data.submitted === 'boolean', 'Gönderim bilgisi geçersiz.');
        requireThat(!data.submitted || words.every(Boolean), 'Bütün kelimeleri doldur.');
        p.words = words;
        p.submitted = data.submitted;
        break;
      }
      case 'switch-team':
        lobby();
        p.team = other(p.team);
        break;
      case 'shuffle-teams': {
        admin();
        lobby();
        const mixed = shuffle(room.players);
        mixed.forEach((p, i) => {
          p.team = i % 2 ? 'blue' : 'red';
        });
        room.notice = 'Takımlar karıştırıldı. Kelimelerin sende kaldı.';
        break;
      }
      case 'settings': {
        admin();
        const duration =
          data.turnDuration === undefined
            ? room.settings.turnDuration
            : integer(data.turnDuration, 30, 120, 'Tur süresi');
        if (data.wordsPerPlayer !== undefined) {
          lobby();
          const count = integer(data.wordsPerPlayer, 5, 10, 'Kelime adedi');
          if (count !== room.settings.wordsPerPlayer) {
            room.settings.wordsPerPlayer = count;
            room.wordsVersion++;
            for (const q of room.players) {
              q.words = Array.from({ length: count }, (_, i) => q.words[i] || '');
              q.submitted = false;
            }
            room.notice = 'Kelime adedi değişti. Yazılarını kontrol edip yeniden onayla.';
          }
        }
        room.settings.turnDuration = duration;
        break;
      }
      case 'start-game': {
        admin();
        lobby();
        requireThat(this.enough(room), 'Her takımda en az iki oyuncu olmalı.');
        requireThat(
          room.players.every((p) => p.submitted),
          'Herkes kelimelerini onaylamalı.',
        );
        requireThat(
          this.connected(room, 'red').length && this.connected(room, 'blue').length,
          'Her takımdan en az bir kişi bağlı olmalı.',
        );
        const cards = room.players.flatMap((p) => p.words.map((word) => ({ id: id(), word })));
        const team = randomInt(2) ? 'blue' : 'red';
        room.game = {
          phase: 1,
          cards,
          pool: shuffle(cards.map((c) => c.id)),
          currentId: null,
          team,
          describerId: null,
          lastDescriber: { red: null, blue: null },
          turnId: id(),
          remainingMs: room.settings.turnDuration * 1000,
          deadline: null,
          countdownEnd: null,
          scores: { red: 0, blue: 0 },
          phaseScores: Array.from({ length: 4 }, () => ({ red: 0, blue: 0 })),
          invalid: [0, 0, 0, 0],
          lastResult: null,
          challenge: null,
          reviewedCards: [],
          waiting: null,
        };
        room.game.describerId = this.chooseDescriber(room, team);
        room.status = 'ready';
        room.notice = 'İlk takım kura ile seçildi. Anlatıcı hazırsa başlasın.';
        break;
      }
      case 'start-turn': {
        requireThat(g && room.status === 'ready', 'Tur şu an başlatılamaz.');
        requireThat(
          p.id === g.describerId && data.turnId === g.turnId,
          'Sıra sende değil.',
          'FORBIDDEN',
        );
        requireThat(this.enough(room), 'Her takımda en az iki oyuncu olmalı.');
        this.draw(room);
        g.deadline = this.now() + g.remainingMs;
        room.status = 'playing';
        break;
      }
      case 'correct': {
        requireThat(
          g && room.status === 'playing' && this.remaining(room) > 0,
          'Tur şu an aktif değil.',
          'STALE',
        );
        requireThat(
          g.describerId === p.id,
          'Doğruyu yalnızca anlatıcı işaretleyebilir.',
          'FORBIDDEN',
        );
        requireThat(
          data.cardId === g.currentId && data.turnId === g.turnId,
          'Bu kelime veya tur değişti.',
          'STALE',
        );
        this.score(room, true);
        break;
      }
      case 'challenge': {
        requireThat(
          g &&
            ['ready', 'playing', 'paused', 'countdown', 'transition', 'finished'].includes(
              room.status,
            ),
          'Şu an itiraz edilemez.',
        );
        const last = g.lastResult;
        const isLast =
          last &&
          last.cardId === data.cardId &&
          last.valid &&
          !last.reviewed &&
          last.turnId === data.turnId &&
          this.now() - last.at <= LIMITS.reviewMs;
        const isCurrent =
          room.status === 'playing' &&
          data.turnId === g.turnId &&
          data.cardId === g.currentId &&
          !g.reviewedCards.includes(data.cardId);
        requireThat(
          isLast || isCurrent,
          'Bu kelime için itiraz süresi bitti veya karar verildi.',
          'STALE',
        );
        requireThat(
          p.team !== (isLast ? last.team : g.team),
          'İtirazı karşı takım yapabilir.',
          'FORBIDDEN',
        );
        this.freeze(room);
        g.challenge = {
          cardId: data.cardId,
          by: p.nickname,
          team: isLast ? last.team : g.team,
          target: isLast ? 'last' : 'current',
        };
        room.status = 'challenge';
        room.notice = 'İtiraz var. Süre durdu; yönetici karar verecek.';
        break;
      }
      case 'resolve-challenge':
        admin();
        requireThat(
          room.status === 'challenge' && typeof data.invalid === 'boolean',
          'Bekleyen itiraz yok.',
        );
        this.resolveChallenge(room, data.invalid);
        break;
      case 'next-phase': {
        admin();
        requireThat(g && room.status === 'transition', 'Aşama henüz tamamlanmadı.');
        requireThat(
          !g.lastResult || this.now() - g.lastResult.at > LIMITS.reviewMs || g.lastResult.reviewed,
          'Son kelime için itiraz süresinin bitmesini bekle.',
        );
        requireThat(this.enough(room), 'Devam etmek için her takımda en az iki oyuncu olmalı.');
        g.phase++;
        g.pool = shuffle(g.cards.map((c) => c.id));
        g.currentId = null;
        g.lastResult = null;
        g.reviewedCards = [];
        if (g.remainingMs > 0 && this.narratorConnected(room)) {
          room.status = 'countdown';
          g.countdownEnd = this.now() + 3000;
        } else this.nextTurn(room);
        break;
      }
      case 'resume-game': {
        // After a dropped connection the returning narrator may continue without the admin.
        if (!(g?.waiting && g.describerId === p.id)) admin();
        requireThat(g && room.status === 'paused', 'Oyun duraklatılmış değil.');
        requireThat(this.enough(room), 'Her takımda en az iki oyuncu olmalı.');
        requireThat(
          this.narratorConnected(room),
          'Anlatıcının dönmesini bekle veya sırayı takım arkadaşına ver.',
        );
        this.proceed(room);
        break;
      }
      case 'skip-describer': {
        admin();
        requireThat(
          g && ['ready', 'paused'].includes(room.status) && data.turnId === g.turnId,
          'Sıra şu an devredilemez.',
          'STALE',
        );
        requireThat(this.canSkip(room), 'Takımda sırayı alabilecek bağlı başka oyuncu yok.');
        if (g.remainingMs <= 0) this.nextTurn(room);
        else this.seatDescriber(room, g.team);
        break;
      }
      case 'pause-game':
        admin();
        requireThat(
          g && ['playing', 'ready', 'countdown'].includes(room.status),
          'Oyun zaten bekliyor.',
        );
        this.pause(room, 'Yönetici oyunu duraklattı.');
        break;
      case 'return-lobby':
        admin();
        requireThat(g, 'Zaten lobidesin.');
        room.status = 'lobby';
        room.game = null;
        room.wordsVersion++;
        room.players.forEach((q) => {
          q.words = [];
          q.submitted = false;
        });
        room.notice = 'Yeni oyun, yeni kelimeler. Fanus yeniden dolsun!';
        break;
      case 'kick':
        admin();
        requireThat(
          typeof data.playerId === 'string' &&
            data.playerId !== p.id &&
            this.player(room, data.playerId),
          'Geçersiz oyuncu.',
        );
        this.remove(room, data.playerId);
        break;
      case 'transfer-admin':
        admin();
        requireThat(this.player(room, data.playerId)?.connected, 'Bağlı bir oyuncu seç.');
        room.adminId = data.playerId;
        room.hostId = null;
        break;
      case 'leave':
        this.remove(room, p.id);
        return;
      default:
        throw new GameError('Bilinmeyen işlem.');
    }
    this.touch(room);
  }
  tickRoom(room) {
    let changed = false;
    const now = this.now();
    const g = room.game;
    if (room.status === 'playing' && g.deadline <= now) {
      this.freeze(room);
      this.nextTurn(room);
      changed = true;
    }
    if (room.status === 'countdown' && g.countdownEnd <= now) {
      g.countdownEnd = null;
      if (!this.enough(room) || !this.narratorConnected(room))
        this.pause(room, 'Oyuncu bekleniyor.');
      else {
        if (!g.currentId) this.draw(room);
        g.deadline = now + g.remainingMs;
        room.status = 'playing';
      }
      changed = true;
    }
    const away = (p, ms) =>
      !p.connected && p.disconnectedAt !== null && now - p.disconnectedAt >= ms;
    if (room.status === 'lobby' && this.connected(room).length)
      for (const p of [...room.players])
        if (away(p, LIMITS.idleSeatMs) && !p.words.some(Boolean)) {
          this.remove(room, p.id);
          changed = true;
        }
    if (
      now - room.updatedAt >= LIMITS.roomTtlMs ||
      room.players.every((p) => away(p, LIMITS.abandonedRoomMs))
    ) {
      this.rooms.delete(room.code);
      changed = true;
    }
    if (changed) this.touch(room);
    return changed;
  }
  canSkip(room) {
    const g = room.game;
    return (
      ['ready', 'paused'].includes(room.status) &&
      this.connected(room, g.team).some((p) => p.id !== g.describerId)
    );
  }
  /** Build a separate projection per recipient; never broadcast the hidden pool. */
  view(room, playerId) {
    const p = this.player(room, playerId);
    if (!p) return null;
    const g = room.game;
    const visible = g && (p.id === g.describerId || p.team !== g.team);
    const card = (cardId) => {
      const c = g?.cards.find((c) => c.id === cardId);
      return c ? { ...c } : null;
    };
    const last = g?.lastResult;
    const lastVisible = last && (p.id === last.describerId || p.team !== last.team);
    return {
      code: room.code,
      version: room.version,
      wordsVersion: room.wordsVersion,
      status: room.status,
      settings: { ...room.settings },
      adminId: room.adminId,
      me: p.id,
      notice: room.notice,
      limits: { players: LIMITS.players },
      players: room.players.map((q) => ({
        id: q.id,
        nickname: q.nickname,
        team: q.team,
        avatar: normalizeAvatar(q.avatar),
        connected: q.connected,
        count: q.words.filter(Boolean).length,
        submitted: q.submitted,
      })),
      myWords: room.status === 'lobby' ? [...p.words] : [],
      game: g
        ? {
            phase: g.phase,
            rule: PHASES[g.phase - 1],
            total: g.cards.length,
            remaining: g.pool.length,
            team: g.team,
            describerId: g.describerId,
            turnId: g.turnId,
            timeMs: this.remaining(room),
            countdown: g.countdownEnd
              ? Math.max(0, Math.ceil((g.countdownEnd - this.now()) / 1000))
              : 0,
            scores: { ...g.scores },
            phaseScores: structuredClone(g.phaseScores),
            invalid: [...g.invalid],
            word: visible && g.currentId ? card(g.currentId) : null,
            lastWord:
              lastVisible && last && this.now() - last.at <= LIMITS.reviewMs
                ? {
                    ...card(last.cardId),
                    valid: last.valid,
                    reviewable: last.valid && !last.reviewed && p.team !== last.team,
                    turnId: last.turnId,
                  }
                : null,
            reviewMs:
              last && !last.reviewed
                ? Math.max(0, LIMITS.reviewMs - (this.now() - last.at) + 1)
                : 0,
            canChallenge:
              visible &&
              p.team !== g.team &&
              room.status === 'playing' &&
              !g.reviewedCards.includes(g.currentId),
            canResume:
              room.status === 'paused' &&
              (p.id === room.adminId || (!!g.waiting && p.id === g.describerId)) &&
              this.enough(room) &&
              this.narratorConnected(room),
            canSkip: p.id === room.adminId && this.canSkip(room),
            challenge: g.challenge
              ? {
                  by: g.challenge.by,
                  word: (g.challenge.target === 'last' ? lastVisible : visible)
                    ? card(g.challenge.cardId)?.word
                    : null,
                }
              : null,
          }
        : null,
    };
  }
  serialize() {
    return {
      schema: 1,
      rooms: [...this.rooms.values()].map((room) => {
        const copy = structuredClone(room);
        if (copy.game) {
          copy.game.remainingMs = this.remaining(room);
          copy.game.deadline = null;
          copy.game.countdownEnd = null;
        }
        return copy;
      }),
    };
  }
  restore(data) {
    requireThat(data?.schema === 1 && Array.isArray(data.rooms), 'Kayıt biçimi desteklenmiyor.');
    for (const room of data.rooms) {
      if (this.now() - room.updatedAt >= LIMITS.roomTtlMs) continue;
      room.players.forEach((p) => {
        p.connected = false;
        p.disconnectedAt = this.now();
      });
      if (room.game && ['playing', 'ready', 'countdown', 'paused'].includes(room.status)) {
        this.pause(
          room,
          'Sunucu yeniden başladı. Herkes dönünce kaldığınız yerden devam edin.',
          true,
        );
        // After a restart someone at the table confirms before the clock runs again.
        if (room.game.waiting) room.game.waiting.until = 0;
      }
      this.rooms.set(room.code, room);
    }
  }
}
module.exports = { GameStore, GameError, PHASES, AVATARS, LIMITS };
