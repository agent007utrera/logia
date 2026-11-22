// =========================================================
// WEBCAMS.JS — versión con PRESENCIA EN FIREBASE (sin host, sin "cotilleo")
// =========================================================
// Requisitos antes de cargar este archivo en una sala:
//   1) Debe existir ya la variable global VIDEO_ROOM (string única por sala).
//   2) Debe existir ya la variable global jugadorActual y la función nombreVisible(id).
//   3) Debe existir en el HTML: <div id="video-grid"></div> y, opcionalmente,
//      #video-status / #video-status-hud.
//   4) ANTES de este archivo hay que cargar, en este orden:
//        <script src="https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js"></script>
//        <script src="https://www.gstatic.com/firebasejs/10.12.2/firebase-database-compat.js"></script>
//        <script>
//          const FIREBASE_CONFIG = { ...tu configuración de Firebase... };
//        </script>
//        <script src="https://unpkg.com/peerjs@1.5.5/dist/peerjs.min.js"></script>
//        <script src="webcams.js"></script>
//
// CÓMO FUNCIONA (para que quede claro qué cambia respecto a antes)
// -------------------------------------------------------
// Ya no hay "host" ni elección de host, ni roster que se reparte entre
// jugadores, ni pings periódicos entre ellos. En su lugar:
//
//   - Cada jugador, al entrar, escribe UNA vez en Firebase "estoy en esta
//     sala" (bajo rooms/<VIDEO_ROOM>/<miPeerId>).
//   - Firebase, con onDisconnect(), borra esa entrada automáticamente y de
//     forma fiable en el instante en que el jugador cierra la pestaña, pierde
//     la conexión o se le cae el wifi — sin que nadie tenga que preguntar
//     "¿sigues ahí?" cada pocos segundos.
//   - Cada jugador simplemente escucha esa lista de la sala. Cuando aparece
//     alguien nuevo, se conecta a él UNA vez. Cuando desaparece, se cuelga
//     UNA vez. No hay bucles reconectando cosas que ya funcionan.
//   - Para no llamarse dos veces a la vez cuando dos jugadores entran casi
//     a la vez, se usa una norma simple: entre dos jugadores, el que tiene
//     el identificador "mayor" alfabéticamente es quien llama; el otro
//     espera la llamada. Así nunca hay dos llamadas cruzándose.
//   - Si una llamada concreta falla de verdad (no porque el jugador se haya
//     ido — Firebase ya nos lo diría — sino por un corte de red puntual),
//     se reintenta esa llamada en concreto, con un pequeño margen de espera,
//     en vez de repasar a todo el mundo constantemente.
// =========================================================

(function () {
    let peer = null;
    let localStream = null;
    let destroyed = false;
    let micActivo = true;
    let camActiva = true;
    let sinCamaraDesdeInicio = false;

    let db = null;
    let roomRef = null;
    let myPresenceRef = null;

    const peerNames = {};              // peerId -> nombre visible
    const peerCamOff = {};             // peerId -> true si tiene la cámara apagada
    const peerJid = {};                // peerId -> id de jugador (jugador1278...) para saber si está muerto
    let vidasJugadores = {};           // jugadorId -> vida (de Firebase: jugadores/<id>/vida)
    const activeCalls = new Map();     // peerId -> MediaConnection
    const retryCount = new Map();      // peerId -> nº de reintentos tras fallo real

    const FOTOS_PERSONAJE = {
        "WETHERBY": "images/f_wetherby.jpg",
        "BREWER": "images/f_brewer.jpg",
        "CRANE": "images/f_crane.jpg",
        "NICHOLS": "images/f_nichols.jpg",
        "PICKMAN": "images/f_pickman.jpg",
        "RICE": "images/f_rice.jpg"
    };

    function fotoDeJugador(name) {
        if (!name) return null;
        const nombreLimpio = name.replace(/\s*\(.*?\)\s*$/, '').toUpperCase();
        return FOTOS_PERSONAJE[nombreLimpio] || null;
    }

    // ---------- jugador en un minijuego (blackjack / ruleta): su webcam muestra un GIF ----------
    // La sala avisa con setJuegoWebcam('blackjack' | 'roulette' | '') al sentarse / levantarse de la mesa.
    // El valor se guarda en Firebase en  jugadores/<id>/juego  (el mismo sitio de donde ya se lee la vida),
    // así lo ven todos los que estén en la sala. Si se cierra la pestaña, Firebase lo borra solo (onDisconnect).
    const GIF_JUEGOS = {
        blackjack: "images/blackjack.gif",
        roulette: "images/roulette.gif"
    };
    let miJuego = "";                  // juego en el que está esta pestaña ("" = ninguno)
    let juegosJugadores = {};          // jugadorId -> juego (de Firebase: jugadores/<id>/juego)

    const MAX_RETRIES = 5;
    const RETRY_BASE_DELAY_MS = 2000;

    const grid = document.getElementById("video-grid");
    const statusEl = document.getElementById("video-status");
    const statusHudEl = document.getElementById("video-status-hud");

    // Estilos para el indicador de "solo audio" (jugador sin cámara).
    const estiloAudio = document.createElement("style");
    estiloAudio.textContent = `
        .video-audio-icon{
            display:none;
            position:absolute;
            inset:0;
            align-items:center;
            justify-content:center;
            font-size:2rem;
            color:#00f0ff;
            background:#03060c;
        }
        .video-fallback-photo{
            display:none;
            position:absolute;
            inset:0;
            width:100%;
            height:100%;
            object-fit:cover;
        }
        .video-card.audio-only .video-audio-icon{ display:flex; }
        .video-card.audio-only video{ display:none; }
        .video-card.audio-only.has-photo .video-audio-icon{ display:none; }
        .video-card.audio-only.has-photo .video-fallback-photo{ display:block; }
        /* Jugador muerto (vida 0): se oculta su webcam y se ve siempre images/muerto.jpg */
        .video-dead-photo{
            display:none;
            position:absolute;
            inset:0;
            width:100%;
            height:100%;
            object-fit:cover;
            background:#000;
        }
        /* Jugador sentado en blackjack / ruleta: en lugar de su webcam se ve el GIF del juego */
        .video-game-img{
            display:none;
            position:absolute;
            inset:0;
            width:100%;
            height:100%;
            object-fit:cover;
            background:#000;
        }
        .video-card.jugando video{ display:none; }
        .video-card.jugando .video-audio-icon{ display:none; }
        .video-card.jugando .video-fallback-photo{ display:none; }
        .video-card.jugando .video-game-img{ display:block; }
        .video-card.dead video{ display:none; }
        .video-card.dead .video-audio-icon{ display:none; }
        .video-card.dead .video-fallback-photo{ display:none; }
        .video-card.dead .video-dead-photo{ display:block; }
        .video-card.dead .video-game-img{ display:none; }
    `;
    document.head.appendChild(estiloAudio);

    // ---------- nombre fiable del jugador ----------
    function getMyDisplayName() {
        if (typeof nombreVisible === "function" &&
            typeof jugadorActual !== "undefined" &&
            jugadorActual &&
            jugadorActual !== "JUGADOR" &&
            jugadorActual !== "jugadorXXXX") {
            return nombreVisible(jugadorActual);
        }
        const savedId = localStorage.getItem("jugador_activo_global");
        if (savedId && typeof nombreVisible === "function") {
            const n = nombreVisible(savedId);
            if (n && n !== "JUGADOR" && n !== savedId.toUpperCase()) return n;
        }
        const savedName = localStorage.getItem("jugador_nombre_real");
        if (savedName &&
            savedName !== "JUGADOR" &&
            savedName !== "jugadorXXXX" &&
            !savedName.startsWith("jugador")) {
            return savedName.toUpperCase();
        }
        return "Jugador";
    }

    // id del jugador de ESTA pestaña (p. ej. "jugador1278"), para marcarlo en la presencia.
    function getMyJid() {
        let id = "";
        if (typeof jugadorActual !== "undefined" && jugadorActual &&
            jugadorActual !== "JUGADOR" && jugadorActual !== "jugadorXXXX") {
            id = jugadorActual;
        } else {
            id = localStorage.getItem("jugador_activo_global") || "";
        }
        return String(id).toLowerCase().trim();
    }

    // ---------- jugador muerto (vida 0): sin webcam, con images/muerto.jpg ----------
    function estaMuerto(jid) {
        if (!jid) return false;
        const v = vidasJugadores[jid];
        if (v === undefined || v === null || v === "") return false;
        const n = Number(v);
        return isFinite(n) && n <= 0;
    }

    function aplicarEstadoMuerte(id) {
        const card = document.getElementById("video-card-" + id);
        if (!card) return;
        const jid = (id === "local") ? getMyJid() : peerJid[id];
        card.classList.toggle("dead", estaMuerto(jid));
    }

    // id de jugador tal cual lo usa la base de datos (p. ej. "jugador1278")
    function getMyRawId() {
        if (typeof jugadorActual !== "undefined" && jugadorActual &&
            jugadorActual !== "JUGADOR" && jugadorActual !== "jugadorXXXX") return String(jugadorActual).trim();
        return String(localStorage.getItem("jugador_activo_global") || "").trim();
    }

    // Muestra (o quita) el GIF del juego en la tarjeta de webcam de "id" ("local" = yo).
    function aplicarJuego(id) {
        const card = document.getElementById("video-card-" + id);
        if (!card) return;
        let juego;
        if (id === "local") {
            juego = miJuego;                                   // lo mío se ve al instante
        } else {
            const jid = peerJid[id];
            juego = jid ? juegosJugadores[jid] : "";
        }
        const ruta = GIF_JUEGOS[juego] || "";
        card.classList.toggle("jugando", !!ruta);
        const img = card.querySelector(".video-game-img");
        if (img && (img.getAttribute("src") || "") !== ruta) {
            if (ruta) img.setAttribute("src", ruta); else img.removeAttribute("src");
        }
    }

    function refrescarJuegos() {
        document.querySelectorAll(".video-card").forEach(card => {
            aplicarJuego(card.id.replace("video-card-", ""));
        });
    }

    // Guarda en Firebase en qué juego estoy (o lo borra).
    function guardarMiJuego() {
        if (!db) return;
        const id = getMyRawId();
        if (!id) return;
        const ref = db.ref("jugadores/" + id + "/juego");
        if (miJuego) {
            ref.onDisconnect().remove().catch(() => {});
            ref.set(miJuego).catch(e => console.warn("[webcams] no se pudo guardar el juego en Firebase:", e && e.message));
        } else {
            ref.remove().catch(e => console.warn("[webcams] no se pudo borrar el juego en Firebase:", e && e.message));
            ref.onDisconnect().cancel().catch(() => {});
        }
    }

    function refrescarMuertes() {
        document.querySelectorAll(".video-card").forEach(card => {
            aplicarEstadoMuerte(card.id.replace("video-card-", ""));
        });
    }

    function setVideoStatus(text, good = false) {
        const color = good ? "#5cdb95" : "#5a7d9b";
        if (statusEl) { statusEl.textContent = text; statusEl.style.color = color; }
        if (statusHudEl) { statusHudEl.textContent = text; statusHudEl.style.color = color; }
    }

    function updateCardName(id, name) {
        const card = document.getElementById("video-card-" + id);
        if (card) {
            const nameEl = card.querySelector(".video-name");
            if (nameEl && name && name !== "Jugador" && name !== "JUGADOR") {
                nameEl.textContent = name;
            }
        }
    }

    function addVideoCard(id, name, stream, isLocal = false, soloAudioForzado = false) {
        let card = document.getElementById("video-card-" + id);
        if (!card) {
            card = document.createElement("div");
            card.className = "video-card";
            card.id = "video-card-" + id;
            card.innerHTML = '<video autoplay playsinline></video><img class="video-fallback-photo" alt=""><img class="video-dead-photo" src="images/muerto.jpg" alt=""><img class="video-game-img" alt=""><div class="video-name"></div><div class="video-audio-icon">🎤</div>';
            grid.appendChild(card);
        }
        const video = card.querySelector("video");
        const finalName = (name && name !== "Jugador" && name !== "JUGADOR")
            ? name
            : (peerNames[id] || name || "Jugador");
        card.querySelector(".video-name").textContent = finalName;
        video.muted = isLocal;
        if (stream && video.srcObject !== stream) video.srcObject = stream;

        const sinVideo = soloAudioForzado || !stream || stream.getVideoTracks().length === 0;
        card.classList.toggle("audio-only", sinVideo);

        const foto = fotoDeJugador(finalName);
        card.classList.toggle("has-photo", sinVideo && !!foto);
        const fotoImg = card.querySelector(".video-fallback-photo");
        if (fotoImg) fotoImg.src = foto || "";

        aplicarEstadoMuerte(id);
        aplicarJuego(id);
        updatePlayerCount();
    }

    function removeVideoCard(id) {
        const card = document.getElementById("video-card-" + id);
        if (card) card.remove();
        updatePlayerCount();
    }

    function updatePlayerCount() {
        const count = document.querySelectorAll(".video-card").length;
        setVideoStatus(`Conectados (${count})`, true);
    }

    // ---------- llamadas de vídeo (PeerJS) ----------
    function shouldICall(otherId) {
        // Norma simple y determinista para que solo uno de los dos llame:
        // el de id "mayor" alfabéticamente inicia la llamada.
        return peer.id > otherId;
    }

    function callPeer(id) {
        if (!peer || peer.destroyed || !localStream || id === peer.id || activeCalls.has(id)) return;

        const call = peer.call(id, localStream, {
            metadata: { name: getMyDisplayName(), room: VIDEO_ROOM }
        });
        activeCalls.set(id, call);
        wireUpCall(call, id);
    }

    function wireUpCall(call, id) {
        call.on("stream", stream => {
            retryCount.set(id, 0); // llamada OK: reseteamos los reintentos
            addVideoCard(id, peerNames[id] || "Jugador", stream, false, !!peerCamOff[id]);
        });

        const onEnded = () => {
            activeCalls.delete(id);
            removeVideoCard(id);
            // Solo reintentamos si el jugador SIGUE en la sala según Firebase
            // (si se fue de verdad, el listener de presencia ya se encarga).
            if (destroyed || !peerNames.hasOwnProperty(id)) return;
            if (!shouldICall(id)) return; // el otro lado es quien reintenta

            const intentos = (retryCount.get(id) || 0) + 1;
            retryCount.set(id, intentos);
            if (intentos > MAX_RETRIES) return;

            const espera = RETRY_BASE_DELAY_MS * intentos;
            setTimeout(() => {
                if (destroyed || !peerNames.hasOwnProperty(id) || activeCalls.has(id)) return;
                callPeer(id);
            }, espera);
        };

        call.on("close", onEnded);
        call.on("error", onEnded);
    }

    function acceptCall(call) {
        const callerId = call.peer;
        const callerName = (call.metadata && call.metadata.name) || peerNames[callerId] || "Jugador";
        peerNames[callerId] = callerName;

        call.answer(localStream);
        activeCalls.set(callerId, call);
        wireUpCall(call, callerId);
    }

    // ---------- sonido de puerta cuando alguien entra o sale de la sala ----------
    // Lo oyen los que YA están en la sala (no el que entra). Se dispara con la presencia de Firebase,
    // así que suena al instante, sin esperar a que la persona hable o a que llegue su vídeo.
    const SONIDO_PUERTA_ENTRA = "audio/opendoor.mp3";      // al entrar alguien   ("" = en silencio)
    const SONIDO_PUERTA_SALE  = "audio/opendoor.mp3";      // al irse alguien     ("" = en silencio)
    const VOLUMEN_PUERTA      = 0.17;                       // 0 a 1: volumen general (más bajo = más lejos)
    const LEJANIA_ECO         = 0.6;                        // 0 a 1: cuánto eco/reverberación de sala grande se mezcla (0 = sin eco)
    const LEJANIA_ECO_SEG     = 1.4;                        // duración de esa reverberación, en segundos
    let presenciaInicial = true;   // true hasta recibir a los que YA estaban: al entrar no suena una puerta por cada uno

    // Efecto de lejanía con Web Audio: solo eco (reverberación) + volumen bajo; el sonido no se amortigua.
    let ctxPuerta = null, impulsoPuerta = null;
    const bufferesPuerta = {};
    function contextoPuerta() {
        if (!ctxPuerta) {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return null;
            ctxPuerta = new AC();
        }
        return ctxPuerta;
    }
    function crearImpulso(ctx) {                              // reverberación sintética (ruido que se apaga), no necesita archivo
        const n = Math.floor(ctx.sampleRate * LEJANIA_ECO_SEG);
        const buf = ctx.createBuffer(2, n, ctx.sampleRate);
        for (let c = 0; c < 2; c++) {
            const d = buf.getChannelData(c);
            for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 2.5);
        }
        return buf;
    }
    function cargarBufferPuerta(ctx, archivo) {
        if (!bufferesPuerta[archivo]) {
            bufferesPuerta[archivo] = fetch(archivo)
                .then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); })
                .then(ab => new Promise((ok, ko) => ctx.decodeAudioData(ab, ok, ko)));
        }
        return bufferesPuerta[archivo];
    }
    function sonarPuertaSimple(archivo) {                     // plan B (sin efecto): mismo sonido, solo más bajito
        try {
            const a = new Audio(archivo);
            a.volume = Math.min(1, VOLUMEN_PUERTA);
            const p = a.play();
            if (p && p.catch) p.catch(() => {});
        } catch (_) {}
    }
    function sonarPuerta(archivo) {
        if (!archivo || presenciaInicial || destroyed) return;
        const ctx = contextoPuerta();
        if (!ctx) { sonarPuertaSimple(archivo); return; }
        // Si el navegador tiene el audio en pausa (aún no ha habido interacción), se intenta reanudar un instante; si no se puede, no suena.
        const listo = ctx.state === "running"
            ? Promise.resolve(true)
            : Promise.race([ctx.resume().catch(() => {}), new Promise(r => setTimeout(r, 300))]).then(() => ctx.state === "running");
        Promise.all([listo, cargarBufferPuerta(ctx, archivo)]).then(([ok, buf]) => {
            if (!ok || destroyed) return;
            if (!impulsoPuerta) impulsoPuerta = crearImpulso(ctx);
            const src = ctx.createBufferSource(); src.buffer = buf;
            const seco = ctx.createGain(); seco.gain.value = VOLUMEN_PUERTA;
            src.connect(seco); seco.connect(ctx.destination);
            if (LEJANIA_ECO > 0) {
                const eco = ctx.createConvolver(); eco.buffer = impulsoPuerta;
                const mezcla = ctx.createGain(); mezcla.gain.value = VOLUMEN_PUERTA * LEJANIA_ECO;
                src.connect(eco); eco.connect(mezcla); mezcla.connect(ctx.destination);
            }
            src.start();
        }).catch(() => sonarPuertaSimple(archivo));          // si falla la carga o el efecto, suena igual (sin efecto)
    }

    // ---------- eventos de presencia (Firebase) ----------
    function handlePeerJoined(id, data) {
        if (!peer || id === peer.id) return;
        sonarPuerta(SONIDO_PUERTA_ENTRA);
        peerNames[id] = (data && data.name) || "Jugador";
        peerCamOff[id] = !!(data && data.camOff);
        peerJid[id] = String((data && data.jid) || "").toLowerCase().trim();
        aplicarEstadoMuerte(id);
        aplicarJuego(id);
        retryCount.set(id, 0);
        if (shouldICall(id)) callPeer(id);
        // Si no me toca llamar, simplemente espero su llamada (peer.on("call")).
    }

    function handlePeerChanged(id, data) {
        if (!peer || id === peer.id) return;
        const name = (data && data.name) || "Jugador";
        peerNames[id] = name;
        updateCardName(id, name);

        peerJid[id] = String((data && data.jid) || "").toLowerCase().trim();
        const camOff = !!(data && data.camOff);
        peerCamOff[id] = camOff;
        const card = document.getElementById("video-card-" + id);
        if (card) {
            card.classList.toggle("audio-only", camOff);
            const foto = fotoDeJugador(name);
            card.classList.toggle("has-photo", camOff && !!foto);
            const fotoImg = card.querySelector(".video-fallback-photo");
            if (fotoImg && foto) fotoImg.src = foto;
        }
        aplicarEstadoMuerte(id);
        aplicarJuego(id);
    }

    function handlePeerLeft(id) {
        if (!peer || id === peer.id) return;
        sonarPuerta(SONIDO_PUERTA_SALE);
        delete peerNames[id];
        delete peerCamOff[id];
        delete peerJid[id];
        retryCount.delete(id);
        const call = activeCalls.get(id);
        if (call) { try { call.close(); } catch (_) {} }
        activeCalls.delete(id);
        removeVideoCard(id);
    }

    function setupPresence() {
        db = firebase.database();
        roomRef = db.ref("rooms/" + VIDEO_ROOM);
        myPresenceRef = db.ref("rooms/" + VIDEO_ROOM + "/" + peer.id);

        // Patrón recomendado por Firebase: cada vez que se restablece la
        // conexión con el servidor, se vuelve a registrar el onDisconnect
        // ANTES de escribir la presencia, para que quede protegida también
        // tras un corte y reconexión (no solo la primera vez).
        db.ref(".info/connected").on("value", snap => {
            if (snap.val() !== true) return;
            myPresenceRef.onDisconnect().remove().then(() => {
                myPresenceRef.set({
                    name: getMyDisplayName(),
                    jid: getMyJid(),
                    camOff: sinCamaraDesdeInicio || !camActiva,
                    ts: firebase.database.ServerValue.TIMESTAMP
                });
            });
        });
        roomRef.on("child_added", snap => handlePeerJoined(snap.key, snap.val()));
        roomRef.on("child_changed", snap => handlePeerChanged(snap.key, snap.val()));
        roomRef.on("child_removed", snap => handlePeerLeft(snap.key));
        // Firebase entrega primero child_added de los que ya estaban y después 'value': a partir de ahí, cada entrada es nueva.
        roomRef.once("value", () => { presenciaInicial = false; });

        if (miJuego) guardarMiJuego();      // por si me senté a una mesa antes de que la presencia estuviera lista

        // Vida de todos los jugadores en tiempo real: vida 0 -> tarjeta "muerta"; si recupera vida, vuelve a la normalidad.
        db.ref("jugadores").on("value", snap => {
            const todos = snap.val() || {};
            const vidas = {};
            const juegos = {};
            Object.keys(todos).forEach(k => {
                if (todos[k] && typeof todos[k] === "object") {
                    vidas[String(k).toLowerCase().trim()] = todos[k].vida;
                    juegos[String(k).toLowerCase().trim()] = String(todos[k].juego || "");
                }
            });
            vidasJugadores = vidas;
            juegosJugadores = juegos;
            refrescarMuertes();
            refrescarJuegos();
        });

        setVideoStatus("Sala activa", true);

        // Si el nombre del jugador se resuelve un poco después de entrar
        // (identidad cargada de forma asíncrona), lo actualizamos una vez.
        setTimeout(() => {
            const myName = getMyDisplayName();
            if (myName && myName !== "Jugador" && myPresenceRef) {
                myPresenceRef.update({ name: myName, jid: getMyJid() }).catch(() => {});
                refrescarMuertes();
                updateCardName("local", myName + " (TÚ)");
            }
        }, 1500);
    }

    function toggleMicrofono() {
        if (!localStream) return;
        micActivo = !micActivo;
        localStream.getAudioTracks().forEach(track => track.enabled = micActivo);
        const btn = document.getElementById("btnMic");
        if (btn) btn.classList.toggle("off", !micActivo);
    }

    function toggleCamara() {
        if (!localStream) return;
        camActiva = !camActiva;
        localStream.getVideoTracks().forEach(track => track.enabled = camActiva);
        const btn = document.getElementById("btnCam");
        if (btn) btn.classList.toggle("off", !camActiva);
        const localCard = document.getElementById("video-card-local");
        if (localCard) {
            localCard.classList.toggle("audio-only", !camActiva);
            const foto = fotoDeJugador(getMyDisplayName());
            localCard.classList.toggle("has-photo", !camActiva && !!foto);
        }
        if (myPresenceRef) {
            myPresenceRef.update({ camOff: sinCamaraDesdeInicio || !camActiva }).catch(() => {});
        }
    }

    // ---------- media ----------
    async function startMedia() {
        let soloAudio = false;
        try {
            localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        } catch (errorConCamara) {
            localStream = await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
            soloAudio = true;
        }
        sinCamaraDesdeInicio = soloAudio;
        addVideoCard("local", getMyDisplayName() + " (TÚ)", localStream, true, soloAudio);
        if (soloAudio) setVideoStatus("Conectado solo con audio", true);

        localStream.getTracks().forEach(track => {
            track.addEventListener("ended", () => {
                setVideoStatus("Cámara/micro cortados", false);
            });
        });
    }

    function createPeer() {
        const options = {
            host: "0.peerjs.com",
            port: 443,
            path: "/",
            secure: true,
            debug: 1,
            config: {
                iceServers: [
                    { urls: "stun:stun.l.google.com:19302" },
                    { urls: "stun:stun1.l.google.com:19302" }
                ]
            }
        };
        peer = new Peer(options);

        peer.on("open", () => {
            setVideoStatus("Conectando con jugadores...", false);
            setupPresence();
        });

        peer.on("call", acceptCall);

        peer.on("disconnected", () => {
            // Se perdió la conexión con el servidor de señalización (no la
            // videollamada en sí). Reintenta reconectar sin perder el ID.
            if (!destroyed && peer && !peer.destroyed) {
                setVideoStatus("Reconectando...");
                try { peer.reconnect(); } catch (_) {}
            }
        });

        peer.on("error", err => {
            console.log("[webcams] error de PeerJS:", err && err.type);
            setVideoStatus("Error de enlace");
        });
    }

    async function iniciarVideollamada() {
        setVideoStatus("Conectando con jugadores...", false);
        try {
            await startMedia();
        } catch (e) {
            setVideoStatus("Sin cámara ni micrófono");
            return;
        }
        createPeer();
    }

    function salirDeLaLlamada(navigate = true) {
        destroyed = true;

        try { if (roomRef) roomRef.off(); } catch (_) {}
        try { if (myPresenceRef) myPresenceRef.remove(); } catch (_) {}

        activeCalls.forEach(call => { try { call.close(); } catch (_) {} });
        activeCalls.clear();

        if (localStream) {
            localStream.getTracks().forEach(track => track.stop());
            localStream = null;
        }
        if (peer) {
            try { peer.destroy(); } catch (_) {}
            peer = null;
        }
    }

    window.addEventListener("beforeunload", () => salirDeLaLlamada(false));
    window.addEventListener("pagehide", () => salirDeLaLlamada(false));

    // Expuestas globalmente porque el resto del HTML de la sala (botones de
    // puerta, etc.) las llama directamente.
    window.salirDeLaLlamada = salirDeLaLlamada;
    window.iniciarVideollamada = iniciarVideollamada;
    window.toggleMicrofono = toggleMicrofono;
    window.toggleCamara = toggleCamara;
    // La sala la llama al sentarse / levantarse de una mesa: 'blackjack', 'roulette' o '' (ninguno).
    window.setJuegoWebcam = function (juego) {
        miJuego = GIF_JUEGOS[juego] ? juego : "";
        aplicarJuego("local");
        guardarMiJuego();
    };

    iniciarVideollamada();
})();
