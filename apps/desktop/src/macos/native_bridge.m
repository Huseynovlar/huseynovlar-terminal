#import <Cocoa/Cocoa.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <objc/runtime.h>
#include <stdint.h>
#include <string.h>

typedef void (*HTTouchBarActionCallback)(const char *action_utf8);

static const void *kHTTouchBarControllerKey = &kHTTouchBarControllerKey;

// ---------------------------------------------------------------------------
// Non-Blocking macOS Power Assertions (Keep Awake via IOKit)
// Never spawns caffeinate or blocks the main UI / IPC thread.
// ---------------------------------------------------------------------------

int ht_keep_awake_acquire(uint32_t *display_id_out, uint32_t *idle_id_out) {
    @autoreleasepool {
        CFStringRef reason = CFSTR("Huseynovlar Terminal active trading session");
        IOPMAssertionID displayID = kIOPMNullAssertionID;
        IOPMAssertionID idleID = kIOPMNullAssertionID;

        IOReturn r1 = IOPMAssertionCreateWithName(
            kIOPMAssertionTypePreventUserIdleDisplaySleep,
            kIOPMAssertionLevelOn,
            reason,
            &displayID
        );
        IOReturn r2 = IOPMAssertionCreateWithName(
            kIOPMAssertionTypePreventUserIdleSystemSleep,
            kIOPMAssertionLevelOn,
            reason,
            &idleID
        );

        if (display_id_out) *display_id_out = (r1 == kIOReturnSuccess) ? (uint32_t)displayID : 0;
        if (idle_id_out) *idle_id_out = (r2 == kIOReturnSuccess) ? (uint32_t)idleID : 0;
        return (r1 == kIOReturnSuccess || r2 == kIOReturnSuccess) ? 1 : 0;
    }
}

void ht_keep_awake_release(uint32_t display_id, uint32_t idle_id) {
    @autoreleasepool {
        if (display_id != 0) {
            IOPMAssertionRelease((IOPMAssertionID)display_id);
        }
        if (idle_id != 0) {
            IOPMAssertionRelease((IOPMAssertionID)idle_id);
        }
    }
}

// ---------------------------------------------------------------------------
// Native macOS Touch ID (LAContext.evaluatePolicy)
// ---------------------------------------------------------------------------

int ht_biometric_is_available(void) {
    @autoreleasepool {
        LAContext *ctx = [[LAContext alloc] init];
        NSError *err = nil;
        BOOL canEval = [ctx canEvaluatePolicy:LAPolicyDeviceOwnerAuthenticationWithBiometrics error:&err];
        return canEval ? 1 : 0;
    }
}

int ht_biometric_evaluate(const char *reason_utf8, char *err_buf, size_t err_buf_len) {
    @autoreleasepool {
        LAContext *ctx = [[LAContext alloc] init];
        NSError *checkErr = nil;
        if (![ctx canEvaluatePolicy:LAPolicyDeviceOwnerAuthenticationWithBiometrics error:&checkErr]) {
            if (err_buf && err_buf_len > 0) {
                const char *msg = checkErr
                    ? [[checkErr localizedDescription] UTF8String]
                    : "Touch ID недоступен на этом Mac";
                snprintf(err_buf, err_buf_len, "%s", msg ? msg : "Touch ID unavailable");
            }
            return 0;
        }

        NSString *reason = reason_utf8
            ? [NSString stringWithUTF8String:reason_utf8]
            : @"Подтвердите личность с помощью Touch ID";

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block BOOL authOk = NO;
        __block NSString *authErrMsg = nil;

        [ctx evaluatePolicy:LAPolicyDeviceOwnerAuthenticationWithBiometrics
            localizedReason:reason
                      reply:^(BOOL success, NSError * _Nullable error) {
            authOk = success;
            if (!success && error) {
                authErrMsg = [error localizedDescription];
            }
            dispatch_semaphore_signal(sem);
        }];

        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);

        if (!authOk && err_buf && err_buf_len > 0) {
            const char *msg = authErrMsg ? [authErrMsg UTF8String] : "Отменено пользователем";
            snprintf(err_buf, err_buf_len, "%s", msg ? msg : "Authentication cancelled");
        }
        return authOk ? 1 : 0;
    }
}

// ---------------------------------------------------------------------------
// Dynamic macOS NSTouchBar Controller (Locked / General / Asset View)
// mode: 0 = Locked/Unauthenticated, 1 = General Pages, 2 = Asset View (/asset/:symbol)
// ---------------------------------------------------------------------------

// Locked mode items (strictly auth-gated — zero trading/app controls)
static NSTouchBarItemIdentifier const kItemUnlockTouchID = @"com.huseynovlar.tb.locked.touchid";

// General mode items
static NSTouchBarItemIdentifier const kItemDashboard = @"com.huseynovlar.tb.nav.dashboard";
static NSTouchBarItemIdentifier const kItemMarkets   = @"com.huseynovlar.tb.nav.markets";
static NSTouchBarItemIdentifier const kItemPortfolio = @"com.huseynovlar.tb.nav.portfolio";
static NSTouchBarItemIdentifier const kItemBmap      = @"com.huseynovlar.tb.nav.bmap";
static NSTouchBarItemIdentifier const kItemSearch    = @"com.huseynovlar.tb.cmdk";
static NSTouchBarItemIdentifier const kItemPrivacy   = @"com.huseynovlar.tb.privacy";
static NSTouchBarItemIdentifier const kItemAiSummary = @"com.huseynovlar.tb.ai";
static NSTouchBarItemIdentifier const kItemLock      = @"com.huseynovlar.tb.lock";

// Asset View mode items
static NSTouchBarItemIdentifier const kItemAssetBack      = @"com.huseynovlar.tb.asset.back";
static NSTouchBarItemIdentifier const kItemAssetReadout   = @"com.huseynovlar.tb.asset.readout";
static NSTouchBarItemIdentifier const kItemAssetTf        = @"com.huseynovlar.tb.asset.tf";
static NSTouchBarItemIdentifier const kItemAssetAlert     = @"com.huseynovlar.tb.asset.alert";
static NSTouchBarItemIdentifier const kItemAssetAi        = @"com.huseynovlar.tb.asset.ai";
static NSTouchBarItemIdentifier const kItemAssetWatchlist = @"com.huseynovlar.tb.asset.watchlist";

static NSArray<NSString *> *ht_timeframes(void) {
    static NSArray<NSString *> *tfs = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        tfs = @[ @"M1", @"M5", @"M15", @"H1", @"H4", @"D1" ];
    });
    return tfs;
}

@interface HTTouchBarController : NSObject <NSTouchBarDelegate>
@property (nonatomic, assign) int mode; // 0=locked, 1=general, 2=asset
@property (nonatomic, copy) NSString *readoutText;
@property (nonatomic, copy) NSString *timeframe;
@property (nonatomic, assign) BOOL inWatchlist;
@property (nonatomic, assign) BOOL privacyMode;
@property (nonatomic, assign) HTTouchBarActionCallback actionCallback;

@property (nonatomic, strong) NSTextField *assetReadoutLabel;
@property (nonatomic, strong) NSSegmentedControl *tfSegmented;
@property (nonatomic, strong) NSButton *watchlistButton;
@property (nonatomic, strong) NSButton *privacyButton;
@property (nonatomic, strong) NSTouchBar *touchBar;
@end

@implementation HTTouchBarController

- (instancetype)init {
    self = [super init];
    if (self) {
        _mode = 0;
        _readoutText = @"Huseynovlar Terminal";
        _timeframe = @"H1";
        _inWatchlist = NO;
        _privacyMode = NO;
    }
    return self;
}

- (void)rebuildTouchBarForWindow:(NSWindow *)window {
    NSTouchBar *bar = [[NSTouchBar alloc] init];
    bar.delegate = self;

    if (self.mode == 2) {
        // Asset View (/asset/:symbol)
        bar.defaultItemIdentifiers = @[
            kItemAssetBack,
            kItemAssetReadout,
            kItemAssetTf,
            kItemAssetAlert,
            kItemAssetAi,
            kItemAssetWatchlist,
        ];
    } else if (self.mode == 1) {
        // General Pages
        bar.defaultItemIdentifiers = @[
            kItemDashboard,
            kItemMarkets,
            kItemPortfolio,
            kItemBmap,
            kItemSearch,
            kItemPrivacy,
            kItemAiSummary,
            kItemLock,
        ];
    } else {
        // Lock Screen / Unauthenticated — strictly auth-gated
        bar.defaultItemIdentifiers = @[ kItemUnlockTouchID ];
    }

    self.touchBar = bar;
    if ([window respondsToSelector:@selector(setTouchBar:)]) {
        window.touchBar = nil;
        window.touchBar = bar;
    }
    NSView *contentView = window.contentView;
    if (contentView && [contentView respondsToSelector:@selector(setTouchBar:)]) {
        contentView.touchBar = nil;
        contentView.touchBar = bar;
    }
    NSResponder *fr = window.firstResponder;
    if (fr && fr != (NSResponder *)window && fr != (NSResponder *)contentView && [fr respondsToSelector:@selector(setTouchBar:)]) {
        [(id)fr setTouchBar:nil];
        [(id)fr setTouchBar:bar];
    }
    if (window.isKeyWindow && NSApp && [NSApp respondsToSelector:@selector(setTouchBar:)]) {
        NSApp.touchBar = nil;
        NSApp.touchBar = bar;
    }
}

// --- Locked action ---
- (void)onUnlockTouchID:(id)sender {
    (void)sender;
    if (self.actionCallback) self.actionCallback("unlock_touch_id");
}

// --- General actions ---
- (void)onNavDashboard:(id)sender { (void)sender; if (self.actionCallback) self.actionCallback("nav:/dashboard"); }
- (void)onNavMarkets:(id)sender   { (void)sender; if (self.actionCallback) self.actionCallback("nav:/markets"); }
- (void)onNavPortfolio:(id)sender { (void)sender; if (self.actionCallback) self.actionCallback("nav:/portfolio"); }
- (void)onNavBmap:(id)sender      { (void)sender; if (self.actionCallback) self.actionCallback("nav:/bmap"); }
- (void)onSearch:(id)sender       { (void)sender; if (self.actionCallback) self.actionCallback("command_bar"); }
- (void)onPrivacy:(id)sender      { (void)sender; if (self.actionCallback) self.actionCallback("privacy_toggle"); }
- (void)onAiSummary:(id)sender    { (void)sender; if (self.actionCallback) self.actionCallback("ai_summary"); }
- (void)onLock:(id)sender         { (void)sender; if (self.actionCallback) self.actionCallback("lock_screen"); }

// --- Asset View actions ---
- (void)onAssetBack:(id)sender      { (void)sender; if (self.actionCallback) self.actionCallback("asset_back"); }
- (void)onAssetAlert:(id)sender     { (void)sender; if (self.actionCallback) self.actionCallback("asset_alert"); }
- (void)onAssetAi:(id)sender        { (void)sender; if (self.actionCallback) self.actionCallback("asset_ai"); }
- (void)onAssetWatchlist:(id)sender { (void)sender; if (self.actionCallback) self.actionCallback("asset_watchlist"); }

- (void)onTimeframeChanged:(NSSegmentedControl *)sender {
    NSInteger idx = sender.selectedSegment;
    NSArray<NSString *> *tfs = ht_timeframes();
    if (idx >= 0 && idx < (NSInteger)tfs.count && self.actionCallback) {
        NSString *cmd = [NSString stringWithFormat:@"tf:%@", tfs[(NSUInteger)idx]];
        self.actionCallback([cmd UTF8String]);
    }
}

- (void)syncTimeframeSegment {
    if (!self.tfSegmented) return;
    NSArray<NSString *> *tfs = ht_timeframes();
    NSUInteger idx = [tfs indexOfObject:self.timeframe ?: @"H1"];
    if (idx != NSNotFound) {
        [self.tfSegmented setSelectedSegment:(NSInteger)idx];
    }
}

- (nullable NSTouchBarItem *)touchBar:(NSTouchBar *)touchBar
                makeItemForIdentifier:(NSTouchBarItemIdentifier)identifier {
    (void)touchBar;

    // Locked mode
    if ([identifier isEqualToString:kItemUnlockTouchID]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        NSButton *btn = [NSButton buttonWithTitle:@"Touch ID Unlock" target:self action:@selector(onUnlockTouchID:)];
        btn.bezelColor = [NSColor systemBlueColor];
        item.view = btn;
        return item;
    }

    // General mode
    if ([identifier isEqualToString:kItemDashboard]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"Дашборд" target:self action:@selector(onNavDashboard:)];
        return item;
    }
    if ([identifier isEqualToString:kItemMarkets]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"Рынок" target:self action:@selector(onNavMarkets:)];
        return item;
    }
    if ([identifier isEqualToString:kItemPortfolio]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"Портфель" target:self action:@selector(onNavPortfolio:)];
        return item;
    }
    if ([identifier isEqualToString:kItemBmap]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"BMAP" target:self action:@selector(onNavBmap:)];
        return item;
    }
    if ([identifier isEqualToString:kItemSearch]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"⌘K" target:self action:@selector(onSearch:)];
        return item;
    }
    if ([identifier isEqualToString:kItemPrivacy]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        NSButton *btn = [NSButton buttonWithTitle:self.privacyMode ? @"Скрыто" : @"Приват"
                                           target:self
                                           action:@selector(onPrivacy:)];
        if (self.privacyMode) btn.bezelColor = [NSColor systemOrangeColor];
        self.privacyButton = btn;
        item.view = btn;
        return item;
    }
    if ([identifier isEqualToString:kItemAiSummary]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        NSButton *btn = [NSButton buttonWithTitle:@"AI Сводка" target:self action:@selector(onAiSummary:)];
        btn.bezelColor = [NSColor systemBlueColor];
        item.view = btn;
        return item;
    }
    if ([identifier isEqualToString:kItemLock]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"Блок" target:self action:@selector(onLock:)];
        return item;
    }

    // Asset View mode
    if ([identifier isEqualToString:kItemAssetBack]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"← Назад" target:self action:@selector(onAssetBack:)];
        return item;
    }
    if ([identifier isEqualToString:kItemAssetReadout]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        NSTextField *label = [NSTextField labelWithString:self.readoutText ?: @""];
        label.font = [NSFont monospacedDigitSystemFontOfSize:12 weight:NSFontWeightSemibold];
        label.textColor = [NSColor labelColor];
        self.assetReadoutLabel = label;
        item.view = label;
        return item;
    }
    if ([identifier isEqualToString:kItemAssetTf]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        NSSegmentedControl *seg = [NSSegmentedControl segmentedControlWithLabels:ht_timeframes()
                                                                    trackingMode:NSSegmentSwitchTrackingSelectOne
                                                                          target:self
                                                                          action:@selector(onTimeframeChanged:)];
        self.tfSegmented = seg;
        [self syncTimeframeSegment];
        item.view = seg;
        return item;
    }
    if ([identifier isEqualToString:kItemAssetAlert]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        item.view = [NSButton buttonWithTitle:@"Алерт" target:self action:@selector(onAssetAlert:)];
        return item;
    }
    if ([identifier isEqualToString:kItemAssetAi]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        NSButton *btn = [NSButton buttonWithTitle:@"AI Прогноз" target:self action:@selector(onAssetAi:)];
        btn.bezelColor = [NSColor systemBlueColor];
        item.view = btn;
        return item;
    }
    if ([identifier isEqualToString:kItemAssetWatchlist]) {
        NSCustomTouchBarItem *item = [[NSCustomTouchBarItem alloc] initWithIdentifier:identifier];
        NSButton *btn = [NSButton buttonWithTitle:self.inWatchlist ? @"★ В списке" : @"☆ В список"
                                           target:self
                                           action:@selector(onAssetWatchlist:)];
        if (self.inWatchlist) btn.bezelColor = [NSColor systemYellowColor];
        self.watchlistButton = btn;
        item.view = btn;
        return item;
    }

    return nil;
}

@end

void ht_touchbar_update(
    void *ns_window_ptr,
    int mode,
    const char *readout_utf8,
    const char *timeframe_utf8,
    int in_watchlist,
    int privacy_mode,
    HTTouchBarActionCallback action_cb
) {
    if (!ns_window_ptr) return;

    NSString *readoutStr = readout_utf8 ? [NSString stringWithUTF8String:readout_utf8] : @"";
    NSString *tfStr = timeframe_utf8 ? [NSString stringWithUTF8String:timeframe_utf8] : @"H1";
    BOOL watchFlag = in_watchlist ? YES : NO;
    BOOL privFlag = privacy_mode ? YES : NO;

    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            NSWindow *window = (__bridge NSWindow *)ns_window_ptr;
            if (!window) return;

            HTTouchBarController *ctrl = objc_getAssociatedObject(window, kHTTouchBarControllerKey);
            BOOL needsRebuild = NO;
            if (!ctrl) {
                ctrl = [[HTTouchBarController alloc] init];
                objc_setAssociatedObject(window, kHTTouchBarControllerKey, ctrl, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
                needsRebuild = YES;
            }

            if (ctrl.mode != mode) {
                ctrl.mode = mode;
                needsRebuild = YES;
            }

            ctrl.readoutText = readoutStr;
            ctrl.timeframe = tfStr;
            ctrl.inWatchlist = watchFlag;
            ctrl.privacyMode = privFlag;
            ctrl.actionCallback = action_cb;

            if (needsRebuild || !ctrl.touchBar) {
                [ctrl rebuildTouchBarForWindow:window];
            } else if (mode == 2) {
                if (ctrl.assetReadoutLabel) {
                    ctrl.assetReadoutLabel.stringValue = readoutStr;
                }
                [ctrl syncTimeframeSegment];
                if (ctrl.watchlistButton) {
                    ctrl.watchlistButton.title = watchFlag ? @"★ В списке" : @"☆ В список";
                    ctrl.watchlistButton.bezelColor = watchFlag ? [NSColor systemYellowColor] : nil;
                }
            } else if (mode == 1) {
                if (ctrl.privacyButton) {
                    ctrl.privacyButton.title = privFlag ? @"Скрыто" : @"Приват";
                    ctrl.privacyButton.bezelColor = privFlag ? [NSColor systemOrangeColor] : nil;
                }
            }
        }
    });
}
