const path = require('path');

const REPORT_PALETTE = Object.freeze({
  primary: '#172A47',
  accent: '#DF1B1B',
  highlight: '#FFBF00',
  text: '#211D1C',
  muted: '#62584D',
  border: '#E7DCC7',
  surface: '#FFF9EB',
  surfaceAlt: '#FAF6ED',
  track: '#EFE5D3',
  white: '#FFFFFF',
});

const universityLogoPath = path.join(
  __dirname,
  '../public/img/Logo_Escudo_Acreditacion_Horizontal.png'
);
const milabLogoPath = path.join(__dirname, '../public/img/milab_logo.png');

function getReportPageLayout(doc) {
  const contentWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const footerY = doc.page.height - doc.page.margins.bottom - 10;

  return {
    contentWidth,
    footerY,
    contentTop: doc.page.margins.top + 88,
    bottomLimit: footerY - 22,
  };
}

function drawReportPageChrome(doc, pageNumber) {
  const { contentWidth, footerY } = getReportPageLayout(doc);
  const topY = 18;
  const headerHeight = 72;

  doc
    .save()
    .fillColor(REPORT_PALETTE.white)
    .rect(doc.page.margins.left, topY, contentWidth, headerHeight)
    .fill()
    .restore();
  doc.image(universityLogoPath, doc.page.margins.left, topY + 5, {
    fit: [220, 58],
    align: 'left',
    valign: 'center',
  });
  doc.image(milabLogoPath, doc.page.width - doc.page.margins.right - 126, topY + 2, {
    fit: [126, 68],
    align: 'right',
    valign: 'center',
  });
  doc
    .font('Helvetica-Bold')
    .fontSize(8)
    .fillColor(REPORT_PALETTE.primary)
    .text('COORDINACIÓN GENERAL\nDE LABORATORIOS', doc.page.margins.left + 188, topY + 25, {
      width: 192,
      align: 'center',
      lineGap: 2,
    });

  const headerBottom = topY + headerHeight + 2;
  doc
    .save()
    .fillColor(REPORT_PALETTE.primary)
    .rect(doc.page.margins.left, headerBottom, contentWidth, 1.5)
    .fill()
    .restore();
  doc
    .save()
    .fillColor(REPORT_PALETTE.accent)
    .rect(doc.page.margins.left, headerBottom, contentWidth * 0.12, 3)
    .fill()
    .fillColor(REPORT_PALETTE.highlight)
    .rect(doc.page.margins.left + contentWidth * 0.12, headerBottom, contentWidth * 0.08, 3)
    .fill()
    .restore();
  doc
    .save()
    .fillColor(REPORT_PALETTE.primary)
    .rect(doc.page.margins.left, footerY - 8, contentWidth, 1)
    .fill()
    .fillColor(REPORT_PALETTE.accent)
    .rect(doc.page.margins.left, footerY - 9, 22, 2)
    .fill()
    .fillColor(REPORT_PALETTE.highlight)
    .rect(doc.page.margins.left + 22, footerY - 9, 18, 2)
    .fill()
    .restore();
  doc
    .font('Helvetica')
    .fontSize(8)
    .fillColor(REPORT_PALETTE.muted)
    .text(`Página ${pageNumber}`, doc.page.width - doc.page.margins.right - 60, footerY, {
      width: 60,
      align: 'right',
      lineBreak: false,
      ellipsis: true,
    });
  doc
    .font('Helvetica')
    .fontSize(7.3)
    .fillColor(REPORT_PALETTE.muted)
    .text(
      'Reporte generado por MiLab. Uso interno institucional.',
      doc.page.margins.left,
      footerY,
      { width: contentWidth - 64, lineBreak: false, ellipsis: true }
    );

  return getReportPageLayout(doc);
}

module.exports = {
  REPORT_PALETTE,
  drawReportPageChrome,
  getReportPageLayout,
};
