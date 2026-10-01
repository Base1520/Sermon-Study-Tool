function allowedHelpVideoUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      ['youtube.com', 'www.youtube.com', 'youtu.be'].includes(url.hostname)
  } catch { return false }
}
module.exports = { allowedHelpVideoUrl }
