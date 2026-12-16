// The poster contains only public fields. In particular, no personal bid ceiling.
async function makePoster(page, lot, image, title) {
  const info = await new Promise((resolve, reject) => wx.getImageInfo({ src: image, success: resolve, fail: reject }))
  const ctx = wx.createCanvasContext('poster', page)
  ctx.setFillStyle('#f8f6ef')
  ctx.fillRect(0, 0, 320, 465)
  ctx.setFillStyle('#143f35')
  ctx.fillRect(0, 0, 320, 54)
  ctx.setFillStyle('#fff7dc')
  ctx.setFontSize(16)
  ctx.fillText('素  叶  拍  卖', 20, 34)
  ctx.setFontSize(11)
  ctx.fillText('SUYE  AUCTION', 210, 33)
  const cropW = Math.min(info.width, info.height * 280 / 260)
  const cropH = cropW * 260 / 280
  ctx.drawImage(info.path, (info.width - cropW) / 2, (info.height - cropH) / 2, cropW, cropH, 20, 74, 280, 260)
  ctx.setFillStyle('#907142')
  ctx.setFontSize(12)
  ctx.fillText('LOT ' + lot.no + '   /   ' + title.slice(0, 16), 20, 359)
  ctx.setFontSize(20)
  ctx.setFillStyle('#143f35')
  ctx.fillText(lot.title.slice(0, 13), 20, 388)
  ctx.setFontSize(12)
  ctx.fillText('结拍时间  ' + lot.endText + '（北京时间）', 20, 415)
  ctx.setFillStyle('#79766d')
  ctx.fillText('素叶拍卖  ·  演示拍品  ·  以实时信息为准', 20, 442)
  return new Promise((resolve, reject) => {
    ctx.draw(false, () => wx.canvasToTempFilePath({ canvasId: 'poster', width: 320, height: 465,
      destWidth: 960, destHeight: 1395, fileType: 'png',
      success: r => resolve(r.tempFilePath), fail: reject }, page))
  })
}
module.exports = { makePoster }
