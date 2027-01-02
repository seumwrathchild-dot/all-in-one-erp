package com.walton.allinoneerp;

import com.journeyapps.barcodescanner.CaptureActivity;
import com.journeyapps.barcodescanner.DecoratedBarcodeView;

public class SquareCaptureActivity extends CaptureActivity {
    @Override
    protected DecoratedBarcodeView initializeContent() {
        setContentView(R.layout.activity_square_capture);
        return findViewById(R.id.zxing_barcode_scanner);
    }
}
