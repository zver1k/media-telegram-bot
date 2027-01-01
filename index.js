const { Telegraf, Markup, session } = require('telegraf')
const youtubedl = require('youtube-dl-exec')
const fs = require('fs')
const fsPromises = require('fs/promises')
const path = require('path')
const crypto = require('crypto')
const { execSync } = require('child_process')
require('dotenv').config({ quiet: true })

const downloadOptions = {
    socketTimeout: 15,
    jsRuntimes: `node:${process.execPath}`,
    forceIpv4: true,
    extractorArgs: 'youtube:skip=hls'
}

function getDownloadOptions(url) {
    const proxy = process.env.YOUTUBE_PROXY?.trim()
    if (!proxy) return downloadOptions
    try {
        const host = new URL(url).hostname.toLowerCase().replace(/\.$/, '')
        const youtube = ['youtube.com', 'youtu.be', 'youtube-nocookie.com']
            .some(domain => host === domain || host.endsWith('.' + domain))
        if (youtube) return { ...downloadOptions, proxy }
    } catch {
        // Let yt-dlp validate non-standard URLs.
    }
    return downloadOptions
}

function downloadError(err, type, sending = false, url = '') {
    const details = [err?.stderr, err?.message, err?.description].join('\n')
    if (/larger than max-filesize|file is too big|entity too large|request too large/i.test(details))
        return { large: true, text: type === 'mp3'
            ? '❌ Аудиофайл слишком большой для Telegram. Попробуйте более короткую запись.'
            : '❌ Файл слишком большой для Telegram. Выберите более низкое качество или более короткое видео.' }
    if (sending)
        return { text: '❌ Файл скачан, но отправить его в Telegram не удалось. Попробуйте ещё раз через несколько минут.' }
    if (/YandexVideoPreview|Unable to extract data_raw/i.test(details))
        return { yandex: true, text: '❌ Не удалось получить видео со страницы Яндекса.\n\nОткройте ролик на сайте-источнике, скопируйте ссылку на него и отправьте её сюда.' }
    if (/requested format is not available|no video formats|no formats found/i.test(details))
        return { text: type === 'mp3'
            ? '❌ Не удалось найти аудиодорожку для MP3. Попробуйте другую ссылку на запись.'
            : '❌ Не удалось подобрать доступный видеоформат. Пришлите прямую ссылку на ролик с сайта-источника.' }
    if (/timed? out|timeout|connection reset|network is unreachable|temporary failure|HTTP Error (429|5\d\d)/i.test(details))
        return { text: '⏳ Сайт временно не отвечает или ограничил запросы. Повторите попытку через несколько минут.' }
    if (/private video|login required|sign in|HTTP Error (401|403)|geo.restricted|not available in your country/i.test(details))
        return { text: '🔒 Сайт ограничил доступ к ролику. Пришлите ссылку на видео, доступное без входа в аккаунт.' }
    if (/HTTP Error (404|410)|video unavailable|has been removed|not found on this server/i.test(details))
        return { text: '❌ Ролик недоступен. Проверьте, открывается ли ссылка в браузере, или пришлите другую.' }
    let site = 'этом сайте'
    try { site = new URL(url).hostname } catch { }
    if (/unsupported (?:URL|site)|URL is not supported|no suitable extractor/i.test(details))
        return { stop: true, text: `❌ Бот не поддерживает скачивание по этой ссылке на ${site}.\n\nПришлите ссылку на сам ролик или найдите его на другом сайте.` }
    if (/no (?:video|media) (?:could be )?found|no (?:video|media) on|does not contain (?:a )?video|no video content/i.test(details))
        return { stop: true, text: `🔎 На этой странице не удалось найти видео. Откройте сам ролик и скопируйте ссылку из меню «Поделиться».` }
    return { text: '❌ Не удалось скачать файл. Проверьте ссылку и повторите попытку позже. Если ошибка повторится, пришлите ссылку с другого сайта.' }
}

function videoOptions(quality) {
    if (!['360', '720', '1080'].includes(quality))
        return { format: 'bestvideo+bestaudio/best', mergeOutputFormat: 'mp4' }
    // res~ выбирает ближайшую короткую сторону, в том числе у вертикальных видео.
    // Общий поток и раздельные дорожки участвуют в одном выборе.
    return {
        format: 'bv*+ba/b',
        formatSort: 'res~' + quality,
        formatSortForce: true,
        mergeOutputFormat: 'mp4'
    }
}


function getVideoDimensions(filePath) {
    try {
        const result = execSync(
            `ffprobe -v quiet -print_format json -show_streams "${filePath}"`,
            { timeout: 5000 }
        )
        const data = JSON.parse(result.toString())
        const videoStream = data.streams.find(s => s.codec_type === 'video')
        if (videoStream) return { width: videoStream.width, height: videoStream.height }
    } catch { }
    return null
}

// Экстрактор yt-dlp для yandex.ru/video сломан (Яндекс убрал data_raw).
// Превью-страница — это обёртка над реальным источником (VK / YouTube / RuTube и т.д.),
// который лежит в разметке schema.org как embedUrl. Достаём его сами и отдаём в yt-dlp.
// Требует Node 18+ (глобальный fetch). Любая ошибка -> null (бот работает как раньше).
//
// Куки НЕ обязательны: сначала пробуем без них — на неблокируемых IP этого достаточно.
// Если Яндекс отдал SmartCaptcha (частая история для датацентровых IP) и заданы куки —
// повторяем запрос с куками. Куки берутся из .env (YANDEX_COOKIE): один раз решаем капчу
// в браузере и копируем строку Cookie запроса к yandex.ru.
const YANDEX_CAPTCHA_RE = /captcha|showcaptcha|smartcaptcha/i
const DEFAULT_HANDLER_TIMEOUT_MS = 3 * 60 * 60 * 1000

const configuredHandlerTimeout = Number(process.env.BOT_HANDLER_TIMEOUT_MS)
const handlerTimeout = Number.isFinite(configuredHandlerTimeout) && configuredHandlerTimeout > 0
    ? configuredHandlerTimeout
    : DEFAULT_HANDLER_TIMEOUT_MS

async function fetchYandexPage(url, useCookie) {
    const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8'
    }
    if (useCookie && process.env.YANDEX_COOKIE) headers['Cookie'] = process.env.YANDEX_COOKIE

    const res = await fetch(url, { redirect: 'follow', headers })
    return res.text()
}

// Достаёт реальный источник из HTML превью-страницы (null, если embedUrl нет)
function normalizeVkEmbed(url) {
    if (!/^https?:\/\/(?:www\.)?(?:vkvideo\.ru|vk\.com)\/video_ext\.php\?/i.test(url)) return url

    const params = new URL(url.replace(/&amp;/gi, '&')).searchParams
    const oid = params.get('oid')
    const id = params.get('id')
    if (!/^-?\d+$/.test(oid) || !/^\d+$/.test(id)) return url

    return `https://vk.com/video${oid}_${id}`
}

function extractYandexSource(html) {
    const m = html.match(/"embedUrl":"([^"]+)"/)
    if (!m) return null

    const embed = m[1].replace(/\\\//g, '/')
    return embed
}

async function resolveYandexVideo(url) {
    try {
        // 1) Пробуем без кук — вдруг IP не блокируется
        let html = await fetchYandexPage(url, false)
        let source = extractYandexSource(html)
        if (source) return source

        // 2) Упёрлись в капчу и есть куки — повторяем с куками
        if (YANDEX_CAPTCHA_RE.test(html) && process.env.YANDEX_COOKIE) {
            html = await fetchYandexPage(url, true)
            source = extractYandexSource(html)
            if (source) return source
        }

        if (YANDEX_CAPTCHA_RE.test(html)) {
            console.log('Yandex: капча (IP заблокирован Яндексом). ' +
                (process.env.YANDEX_COOKIE ? 'Куки не помогли или протухли.' : 'YANDEX_COOKIE не задан.'))
        } else {
            console.log('Yandex: embedUrl не найден на странице')
        }
        return null
    } catch {
        return null
    }
}

const bot = new Telegraf(process.env.BOT_TOKEN, {
    // Загрузка и отправка больших файлов может занимать заметно больше стандартных 90 секунд.
    handlerTimeout,
    telegram: {
        apiRoot: process.env.TG_API_BASE_URL || 'https://api.telegram.org'
    }
})

bot.use(session())

// Уведомления админу об ошибках. ADMIN_CHAT_ID — твой Telegram user id (узнать у @userinfobot).
// Если не задан — уведомления просто не шлются. Защита от спама: одинаковый текст не чаще раза в 30 сек.
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID
const adminNotifyThrottle = new Map()

async function notifyAdmin(text) {
    if (!ADMIN_CHAT_ID) return

    const now = Date.now()
    const last = adminNotifyThrottle.get(text)
    if (last && now - last < 30000) return
    adminNotifyThrottle.set(text, now)

    try {
        await bot.telegram.sendMessage(ADMIN_CHAT_ID, text, { disable_web_page_preview: true })
    } catch (e) {
        console.error('Не удалось отправить уведомление админу:', e.message)
    }
}

// Короткая выжимка из ошибки yt-dlp/прочего (stderr приоритетнее, обрезаем длину)
function errDetail(err) {
    let d = (err && err.stderr) || (err && err.message) || String(err)
    d = d.toString().trim()
    return d.length > 600 ? d.slice(0, 600) + '…' : d
}

const tmpDir = path.join(__dirname, 'tmp')

if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir)
}

const activeDownloads = new Map()
const cooldown = new Map()

// очистка временных файлов и кэша в памяти
setInterval(async () => {

    // 1. Очистка старых файлов в папке tmp
    try {
        const files = await fsPromises.readdir(tmpDir)

        for (const file of files) {
            const filePath = path.join(tmpDir, file)
            const stat = await fsPromises.stat(filePath)

            const age = Date.now() - stat.mtimeMs
            if (age > 3600000) { // 1 час
                await fsPromises.unlink(filePath).catch(() => { })
            }
        }
    } catch (err) {
        console.error("Ошибка при очистке tmp:", err.message)
    }

    // 2. Очистка cooldown для защиты от утечки памяти
    const now = Date.now()
    for (const [userId, lastTime] of cooldown.entries()) {
        if (now - lastTime > 60000) { // удаляем тех, кто писал больше минуты назад
            cooldown.delete(userId)
        }
    }

    // 3. Очистка зависших загрузок (если youtube-dl завис навсегда)
    for (const [userId, startTime] of activeDownloads.entries()) {
        if (now - startTime > 10800000) { // 3 часа (скачивание длится слишком долго - удаляем блокировку)
            activeDownloads.delete(userId)
        }
    }

    // 4. Очистка throttle уведомлений админу
    for (const [text, lastTime] of adminNotifyThrottle.entries()) {
        if (now - lastTime > 60000) {
            adminNotifyThrottle.delete(text)
        }
    }

}, 1800000)

bot.start(ctx => {

    ctx.reply(
        `🚀 DamirMedia Video Downloader

Поддерживаемые сервисы:

▶️ YouTube
🎵 TikTok
📸 Instagram
📺 VK / VK Clips
📡 Rutube
🟠 OK.ru
🐦 Twitter / X
📌 Pinterest
🟢 Pikabu
🟡 Яндекс.Видео

📎 Просто отправьте ссылку.

Создатель: DamirMedia`
    )

})

bot.on('text', async ctx => {

    const url = ctx.message.text.trim()

    if (!/^https?:\/\//i.test(url))
        return ctx.reply('❌ Отправьте корректную ссылку')

    const now = Date.now()
    const last = cooldown.get(ctx.from.id)

    if (last && now - last < 4000)
        return ctx.reply('⚠️ Подождите несколько секунд')

    cooldown.set(ctx.from.id, now)

    if (!ctx.session) ctx.session = {}
    // сообщение ожидания
    let serviceEmoji = '🔎'
    if (url.includes('pikabu.ru')) serviceEmoji = '🟢'
    if (url.includes('youtube.com') || url.includes('youtu.be')) serviceEmoji = '▶️'
    if (url.includes('tiktok.com')) serviceEmoji = '🎵'
    if (url.includes('instagram.com')) serviceEmoji = '📸'
    if (url.includes('vk.com')) serviceEmoji = '📺'
    if (url.includes('yandex.ru')) serviceEmoji = '🟡'

    const loadingMsg = await ctx.reply(`${serviceEmoji} Получаю информацию...`)

    // Яндекс.Видео — достаём реальный источник из превью-страницы
    let downloadUrl = url
    if (/yandex\.ru\/video\//.test(url)) {
        const resolved = await resolveYandexVideo(url)
        if (resolved) downloadUrl = resolved
    }
    downloadUrl = normalizeVkEmbed(downloadUrl)
    ctx.session.url = downloadUrl

    let info = null

    try {

        info = await youtubedl(downloadUrl, {
            dumpSingleJson: true,
            noWarnings: true,
            ...getDownloadOptions(downloadUrl)
        })

    } catch (err) {

        console.log("Metadata error:", err.message)
        const failure = downloadError(err, 'video', false, downloadUrl)
        if (failure.yandex || failure.stop) {
            ctx.session.url = null
            try { await ctx.deleteMessage(loadingMsg.message_id) } catch { }
            await ctx.reply(failure.text)
            await notifyAdmin(`❌ Ошибка получения видео\nUser: ${ctx.from.id}\nURL: ${downloadUrl}\n\n${errDetail(err)}`)
            return
        }

    }

    const keyboard = Markup.inlineKeyboard([
        [
            Markup.button.callback('🎬 360p', 'video_360'),
            Markup.button.callback('🎬 720p', 'video_720')
        ],
        [
            Markup.button.callback('🎬 1080p', 'video_1080'),
            Markup.button.callback('🎬 Лучшее', 'video_best')
        ],
        [
            Markup.button.callback('🎵 Скачать MP3', 'mp3')
        ]
    ])

    if (info && info.thumbnail) {

        const title = info.title || 'Видео'

        const duration = info.duration
            ? Math.floor(info.duration / 60) + ':' + (info.duration % 60).toString().padStart(2, '0')
            : '—'

        const views = info.view_count
            ? info.view_count.toLocaleString()
            : '—'

        let thumb = info.thumbnail || ""

        if (thumb.includes("maxresdefault"))
            thumb = thumb.replace("maxresdefault", "hqdefault")

        if (!thumb.startsWith("http"))
            thumb = null

        const message =
            `🎬 ${title}

⏱ Длительность: ${duration}
👁 Просмотры: ${views}

Если нужного качества нет, подберу ближайшее.\nВыберите формат:`

        if (thumb) {

            try {
                // удалить сообщение ожидания
                try { await ctx.deleteMessage(loadingMsg.message_id) } catch { }
                await ctx.replyWithPhoto(
                    { url: thumb },
                    {
                        caption: message,
                        ...keyboard
                    }
                )

            } catch (err) {

                console.log("Thumbnail error:", err.message)
                try { await ctx.deleteMessage(loadingMsg.message_id) } catch { }
                await ctx.reply(message, keyboard)

            }

        } else {
            try { await ctx.deleteMessage(loadingMsg.message_id) } catch { }
            await ctx.reply(message, keyboard)

        }

    } else {
        try { await ctx.deleteMessage(loadingMsg.message_id) } catch { }
        await ctx.reply(
            "📥 Ссылка получена\n\nЕсли нужного качества нет, подберу ближайшее.\nВыберите формат:",
            keyboard
        )

    }

})

bot.action(/video_(.+)|mp3/, async ctx => {

    const userId = ctx.from.id
    const url = ctx.session?.url
    const action = ctx.match[0]

    if (!url)
        return ctx.answerCbQuery('Ссылка устарела')

    if (activeDownloads.has(userId))
        return ctx.answerCbQuery('⏳ Загрузка уже выполняется')

    activeDownloads.set(userId, Date.now())

    let loading
    let sending = false
    let updates = Promise.resolve()
    function status(text, final = false) {
        updates = updates.then(async () => {
            try {
                await ctx.telegram.editMessageText(ctx.chat.id, loading.message_id, undefined, text)
            } catch {
                if (final) await ctx.reply(text).catch(() => {})
            }
        })
        return updates
    }

    const id = crypto.randomBytes(6).toString('hex')

    const type = action === 'mp3' ? 'mp3' : 'video'
    const quality = type === 'video' ? action.replace('video_', '') : null
    const ext = type === 'mp3' ? 'mp3' : 'mp4'

    const output = path.join(tmpDir, `${id}.${ext}`)

    try {

        await ctx.answerCbQuery().catch(() => {})
        loading = await ctx.reply('⬇️ Начинаю загрузку...')

        const args = {
            output,
            concurrentFragments: 8,
            retries: 3,
            maxFilesize: '1900M',
            noCheckCertificates: true,
            ...getDownloadOptions(url),
            geoBypass: true
        }

        if (type === 'mp3') {

            args.extractAudio = true
            args.audioFormat = 'mp3'

        } else {

            Object.assign(args, videoOptions(quality))
        }

        const subprocess = youtubedl.exec(url, args)

        let progress = 0
        subprocess.stdout.on('data', data => {
            const match = data.toString().match(/\[download]\s+([\d.]+)%/)
            if (!match) return
            const p = Number(match[1])
            if (p - progress > 10) {
                progress = p
                status(`⬇️ ${p.toFixed(1)}%`)
            }
        })

        await subprocess
        if (!fs.existsSync(output)) throw new Error('Missing download output')
        sending = true
        await status('📤 Отправляю файл...')
        let done = '✅ Готово'

        if (type === 'mp3') {

            await ctx.replyWithAudio({
                source: output
            })

        } else {

            const videoExtra = {}

            const dims = getVideoDimensions(output)
            if (dims) {
                videoExtra.width = dims.width
                videoExtra.height = dims.height
                const actual = Math.min(dims.width, dims.height)
                if (actual > 0 && Number(quality) && actual !== Number(quality))
                    done = `✅ Готово. Вместо ${quality}p отправлено ${actual}p — ближайшее доступное качество.`
            }

            await ctx.replyWithVideo({ source: output }, videoExtra)

        }

        await status(done, true)
    } catch (err) {
        console.error(err)
        const failure = downloadError(err, type, sending, url)
        await status(failure.text, true)
        if (!failure.large) {
            await notifyAdmin(
                `❌ Ошибка скачивания\n` +
                `User: ${ctx.from?.id}${ctx.from?.username ? ' @' + ctx.from.username : ''}\n` +
                `Формат: ${action}\n` +
                `URL: ${url}\n\n` +
                errDetail(err)
            )
        }

    } finally {
        activeDownloads.delete(userId)
        await fsPromises.unlink(output).catch(err => {
            if (err.code !== 'ENOENT') console.error(err)
        })
    }

})

bot.catch((err, ctx) => {

    console.error('BOT ERROR', err)

    notifyAdmin(
        `⚠️ BOT ERROR\n` +
        `User: ${ctx?.from?.id || '—'}\n` +
        `Update: ${ctx?.updateType || '—'}\n\n` +
        errDetail(err)
    )

    try { ctx.reply('⚠️ Произошла ошибка') } catch { }

})

// Необработанные сбои на уровне процесса — тоже шлём админу
process.on('unhandledRejection', err => {
    console.error('UNHANDLED REJECTION', err)
    notifyAdmin('🛑 unhandledRejection\n\n' + errDetail(err))
})

bot.launch()

console.log('🚀 DamirMedia Bot started')

if (ADMIN_CHAT_ID) {
    notifyAdmin('🚀 Бот запущен')
} else {
    console.log('ℹ️ ADMIN_CHAT_ID не задан — уведомления админу отключены')
}

function stopBot(signal) {
    try {
        bot.stop(signal)
    } catch (err) {
        // Telegraf выбрасывает эту ошибку, если сигнал пришёл до завершения bot.launch().
        if (err?.message !== 'Bot is not running!') console.error('Ошибка остановки бота:', err)
    }
}

process.once('SIGINT', () => stopBot('SIGINT'))
process.once('SIGTERM', () => stopBot('SIGTERM'))
