// Обновляет встроенный бинарник yt-dlp до последней версии после установки.
// Запускается из postinstall. Ошибки не валят install (например, если нет сети).

const path = require('path')
const { execFileSync } = require('child_process')

try {
    const pkgDir = path.dirname(require.resolve('youtube-dl-exec/package.json'))
    const binName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
    const bin = path.join(pkgDir, 'bin', binName)

    console.log('Обновляю yt-dlp:', bin)
    execFileSync(bin, ['-U'], { stdio: 'inherit' })
} catch (err) {
    console.warn('Не удалось обновить yt-dlp (пропускаю):', err.message)
}
