// Encode a synthetic 16:10 monitor through the browser's own JPEG codec. The
// viewer receives a regular binary frame and does its own decode, paint and fit.
export function monitorImage(dimensions) {
  const canvas = document.createElement('canvas')
  canvas.width = dimensions.width
  canvas.height = dimensions.height
  const c = canvas.getContext('2d')
  c.scale(canvas.width / 1440, canvas.height / 900)
  const sky = c.createLinearGradient(0, 0, 0, 710)
  for (const [at, color] of [[0, '#6e91cc'], [.48, '#efb8ae'], [1, '#ffe5bf']]) sky.addColorStop(at, color)
  c.fillStyle = sky
  c.fillRect(0, 0, 1440, 900)
  c.fillStyle = '#fff5d6'
  c.beginPath()
  c.arc(1000, 340, 97, 0, Math.PI * 2)
  c.fill()
  for (const [i, color] of ['#bea7bc', '#9e98bb', '#697aa6', '#354e7c', '#1c3158'].entries()) {
    c.fillStyle = color
    c.beginPath()
    c.moveTo(0, 900)
    for (let x = 0; x <= 1440; x += 2) {
      c.lineTo(x, 403 + i * 88 + Math.sin(x / 197 + i * 2) * 75 + Math.sin(x / 80 - i) * 20)
    }
    c.lineTo(1440, 900)
    c.fill()
  }
  c.fillStyle = '#162c4c'
  c.font = 'bold 22px system-ui'
  c.fillText('DevLauncher     File     Edit     View     Window     Help', 20, 32)
  c.fillText('09:41', 1350, 32)
  return canvas.toDataURL('image/jpeg').split(',')[1]
}
