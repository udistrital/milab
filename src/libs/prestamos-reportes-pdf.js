const PDFDocument = require('pdfkit');
const {
  REPORT_PALETTE,
  drawReportPageChrome,
  getReportPageLayout,
} = require('./reportes-pdf-layout');

function printable(value) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 360);

  return text || '-';
}

function renderPrestamosReportPdf({ title, subtitle, metadata = [], sections = [] }) {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({
      size: 'A4',
      margin: 42,
      info: { Title: printable(title), Author: 'MiLab' },
    });
    const chunks = [];
    pdf.on('data', (chunk) => chunks.push(chunk));
    pdf.on('end', () => resolve(Buffer.concat(chunks)));
    pdf.on('error', reject);

    const { contentWidth, bottomLimit } = getReportPageLayout(pdf);
    let pageNumber = 1;

    const drawHeading = (continued = false) => {
      pdf.x = pdf.page.margins.left;
      pdf.y = pdf.page.margins.top + 61;
      pdf
        .font('Helvetica-Bold')
        .fontSize(15)
        .fillColor(REPORT_PALETTE.primary)
        .text(printable(title), { width: contentWidth });
      pdf
        .font('Helvetica')
        .fontSize(8.5)
        .fillColor(REPORT_PALETTE.muted)
        .text(continued ? `${printable(subtitle)} · Continuación` : printable(subtitle), {
          width: contentWidth,
        });
      if (!continued && metadata.length) {
        pdf
          .moveDown(0.35)
          .font('Helvetica')
          .fontSize(8)
          .fillColor(REPORT_PALETTE.text)
          .text(metadata.map(printable).join('   ·   '), { width: contentWidth });
      }
      pdf.moveDown(0.6);
    };

    const addPage = () => {
      pdf.addPage();
      pageNumber += 1;
      drawReportPageChrome(pdf, pageNumber);
      drawHeading(true);
    };

    const ensureSpace = (height) => {
      if (pdf.y + height > bottomLimit) {
        addPage();
      }
    };

    const drawSectionTitle = (text) => {
      ensureSpace(32);
      const y = pdf.y;
      pdf
        .save()
        .fillColor(REPORT_PALETTE.highlight)
        .rect(pdf.page.margins.left, y, 4, 17)
        .fill()
        .restore();
      pdf
        .font('Helvetica-Bold')
        .fontSize(10)
        .fillColor(REPORT_PALETTE.primary)
        .text(printable(text), pdf.page.margins.left + 10, y + 2, {
          width: contentWidth - 10,
        });
      pdf.y = y + 25;
    };

    const drawTable = (section) => {
      const columns = section.columns || [];
      const rows = section.rows?.length
        ? section.rows
        : [[section.emptyText || 'No hay registros para los criterios seleccionados.']];
      if (!columns.length) return;

      const widthTotal = columns.reduce((total, column) => total + column.width, 0);
      const widths = columns.map((column) => (contentWidth * column.width) / widthTotal);
      const drawHeader = () => {
        const headerY = pdf.y;
        pdf
          .save()
          .fillColor(REPORT_PALETTE.primary)
          .rect(pdf.page.margins.left, headerY, contentWidth, 23)
          .fill()
          .restore();
        let x = pdf.page.margins.left;
        columns.forEach((column, index) => {
          pdf
            .font('Helvetica-Bold')
            .fontSize(7.5)
            .fillColor(REPORT_PALETTE.white)
            .text(printable(column.label), x + 6, headerY + 7, {
              width: widths[index] - 12,
              height: 12,
              ellipsis: true,
            });
          x += widths[index];
        });
        pdf.y = headerY + 23;
      };

      ensureSpace(46);
      drawHeader();
      rows.forEach((row, rowIndex) => {
        const cells = Array.isArray(row) ? row : [row];
        const values = columns.map((_, index) => printable(cells[index]));
        const heights = values.map((value, index) =>
          pdf.heightOfString(value, {
            width: Math.max(12, widths[index] - 12),
            font: 'Helvetica',
            fontSize: 7.5,
            lineGap: 1,
          })
        );
        const rowHeight = Math.max(23, ...heights.map((height) => height + 10));

        if (pdf.y + rowHeight > bottomLimit) {
          addPage();
          drawHeader();
        }

        const rowY = pdf.y;
        pdf
          .save()
          .fillColor(rowIndex % 2 ? REPORT_PALETTE.surfaceAlt : REPORT_PALETTE.surface)
          .rect(pdf.page.margins.left, rowY, contentWidth, rowHeight)
          .fill()
          .restore();
        pdf
          .save()
          .strokeColor(REPORT_PALETTE.border)
          .lineWidth(0.4)
          .moveTo(pdf.page.margins.left, rowY + rowHeight)
          .lineTo(pdf.page.margins.left + contentWidth, rowY + rowHeight)
          .stroke()
          .restore();

        let x = pdf.page.margins.left;
        values.forEach((value, index) => {
          pdf
            .font('Helvetica')
            .fontSize(7.5)
            .fillColor(REPORT_PALETTE.text)
            .text(value, x + 6, rowY + 5, {
              width: widths[index] - 12,
              height: rowHeight - 8,
              lineGap: 1,
              ellipsis: true,
            });
          x += widths[index];
        });
        pdf.y = rowY + rowHeight;
      });

      pdf.moveDown(0.6);
    };

    drawReportPageChrome(pdf, pageNumber);
    drawHeading();
    sections.forEach((section) => {
      drawSectionTitle(section.title);
      drawTable(section);
    });
    pdf.end();
  });
}

function renderStaffActivityPdf({ actorName, actorDocument, rangeLabel, activities }) {
  const rows = (activities || []).map((activity) => [
    activity.fecha,
    activity.modulo,
    activity.accion,
    activity.detalle,
  ]);

  return renderPrestamosReportPdf({
    title: 'Reporte de gestión del laboratorista',
    subtitle: 'Histórico de acciones registradas en MiLab',
    metadata: [
      `Laboratorista: ${printable(actorName)}`,
      `Documento: ${printable(actorDocument)}`,
      `Periodo: ${printable(rangeLabel)}`,
      `Registros: ${rows.length}`,
    ],
    sections: [
      {
        title: 'Actividad registrada',
        columns: [
          { label: 'Fecha y hora', width: 1.25 },
          { label: 'Módulo', width: 1.2 },
          { label: 'Acción', width: 1.6 },
          { label: 'Detalle', width: 2.4 },
        ],
        rows,
      },
    ],
  });
}

function renderLaboratoryStatusPdf({ laboratory, generatedAt, sections }) {
  return renderPrestamosReportPdf({
    title: 'Reporte de estado del laboratorio',
    subtitle: 'Fotografía operativa al momento de generación',
    metadata: [
      `Laboratorio: ${printable(laboratory.nombre)}`,
      `Facultad: ${printable(laboratory.facultad)}`,
      `Generado: ${printable(generatedAt)}`,
    ],
    sections,
  });
}

module.exports = {
  renderLaboratoryStatusPdf,
  renderStaffActivityPdf,
};
