// A test window for the KWin sandbox (tests/kwin/sandbox.py builds it).
//
//   testwindow APP_ID TITLE [WIDTHxHEIGHT] [fixed] [dialog] [frameless] [maximized] [maximize-late] [log-resizes] [retitle=NEW] [retitle-ms=MS] [resize-to=WxH] [resize-ms=MS]
//
// The app id becomes the window's resourceClass in KWin, so scenarios can run
// several apps side by side. "fixed" makes the window non-resizable; "maximized"
// opens it maximized, as apps that remember being maximized do. "dialog" makes its minimum
// width its width, as a dialog sized to its content (Thunderbird's password prompt); "frameless"
// asks KWin for no title bar (QGIS's splash, Kdenlive's welcome screen). "maximize-late" asks to be
// maximized just after showing, before KWin confirms the window (Kdenlive). "retitle=NEW"
// changes the title to NEW shortly after the window is shown (300 ms, or MS), as browsers do.
// Several come one after another, that long apart: a page on the way to another.
// "resize-to=WxH" makes the app resize its window itself, MS after it is shown (600 ms by default),
// as Firefox does when it reopens after a crash.
// "log-resizes" prints "RESIZE <w> <h>" to stderr for every size the window takes (its client
// size, without the title bar), so a scenario can tell a size the app was sent on the way.
#include <QColor>
#include <QGuiApplication>
#include <QPainter>
#include <QRasterWindow>
#include <QResizeEvent>
#include <QTimer>

#include <cstdio>

class Window : public QRasterWindow
{
public:
    bool logResizes = false;

protected:
    void resizeEvent(QResizeEvent *event) override
    {
        if (logResizes) {
            std::fprintf(stderr, "RESIZE %d %d\n", event->size().width(), event->size().height());
            std::fflush(stderr);
        }
        QRasterWindow::resizeEvent(event);
    }

    void paintEvent(QPaintEvent *) override
    {
        QPainter(this).fillRect(QRect(QPoint(), size()), QColor(0x3b, 0x6e, 0xa5));
    }
};

int main(int argc, char **argv)
{
    QGuiApplication app(argc, argv);
    const QStringList args = app.arguments();
    if (args.size() < 3) {
        return 2;
    }
    QGuiApplication::setDesktopFileName(args[1]);
    Window window;
    window.logResizes = args.contains(QStringLiteral("log-resizes"));
    window.setTitle(args[2]);
    QSize size(800, 500);
    if (args.size() > 3 && args[3].contains(QLatin1Char('x'))) {
        const QStringList parts = args[3].split(QLatin1Char('x'));
        size = QSize(parts[0].toInt(), parts[1].toInt());
    }
    window.resize(size);
    if (args.contains(QStringLiteral("dialog"))) {
        window.setMinimumWidth(size.width());
    }
    if (args.contains(QStringLiteral("frameless"))) {
        window.setFlag(Qt::FramelessWindowHint);
    }
    if (args.contains(QStringLiteral("fixed"))) {
        window.setMinimumSize(size);
        window.setMaximumSize(size);
    }
    if (args.contains(QStringLiteral("maximized"))) {
        window.showMaximized();
    } else {
        window.show();
    }
    if (args.contains(QStringLiteral("maximize-late"))) {
        QTimer::singleShot(0, &window, [&window]() {
            window.showMaximized();
        });
    }
    int retitleMs = 300;
    for (const QString &arg : args) {
        if (arg.startsWith(QStringLiteral("retitle-ms="))) {
            retitleMs = arg.mid(11).toInt();
        }
    }
    int retitles = 0;
    for (const QString &arg : args) {
        if (arg.startsWith(QStringLiteral("retitle="))) {
            const QString title = arg.mid(8);
            QTimer::singleShot(retitleMs * ++retitles, &window, [&window, title]() { window.setTitle(title); });
        }
    }
    int resizeMs = 600;
    for (const QString &arg : args) {
        if (arg.startsWith(QStringLiteral("resize-ms="))) {
            resizeMs = arg.mid(10).toInt();
        }
    }
    for (const QString &arg : args) {
        if (arg.startsWith(QStringLiteral("resize-to="))) {
            const QStringList parts = arg.mid(10).split(QLatin1Char('x'));
            const QSize to(parts[0].toInt(), parts[1].toInt());
            QTimer::singleShot(resizeMs, &window, [&window, to]() { window.resize(to); });
        }
    }
    return app.exec();
}
