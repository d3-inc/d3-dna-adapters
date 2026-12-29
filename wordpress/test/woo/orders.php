<?php
// Products and orders for the checks, and what the shop was told about them.
use D3\Dna\PayLink;
use D3\Dna\PaySession;

function product($price = '12.49', $stock = null)
{
    $product = new WC_Product_Simple();
    $product->set_props(['name' => 'Ebook', 'regular_price' => $price, 'virtual' => true, 'downloadable' => true, 'manage_stock' => $stock !== null, 'stock_quantity' => $stock, 'status' => 'publish']);
    $file = new WC_Product_Download();
    $file->set_id('f1');
    $file->set_name('Ebook');
    $file->set_file('https://shop.example/ebook.pdf');
    $product->set_downloads([$file]);
    $product->save();
    return $product;
}

function order(array $props = [], $product = null, $quantity = 1)
{
    $order = wc_create_order(['status' => 'pending']);
    $order->add_product($product ?? $GLOBALS['ebook'], $quantity);
    $order->set_billing_email('buyer@example.com');
    $order->calculate_totals();
    $order->set_props($props);
    $order->save();
    return $order;
}

function fresh(WC_Order $order)
{
    wp_cache_flush();
    return wc_get_order($order->get_id());
}

function price(WC_Order $order, $key = null)
{
    return PayLink::price(fresh($order), $key ?? $order->get_order_key());
}

function session_for(WC_Order $order, $cents = 1249, $expires = null)
{
    return PaySession::create($order->get_id(), $cents, $expires ?? time() + 900);
}

/** Orders keep their notes as comments, whichever storage holds the order itself. */
function notes_with(WC_Order $order, $text)
{
    return count(array_filter(wc_get_order_notes(['order_id' => $order->get_id()]), function ($note) use ($text) {
        return stripos($note->content, $text) !== false;
    }));
}

function mails_with($text)
{
    return count(array_filter($GLOBALS['mails'], function ($mail) use ($text) {
        return stripos($mail['subject'] . ' ' . $mail['message'], $text) !== false;
    }));
}

/** An order, its session, what happens in between, and what DNA is then told. */
function after(callable $change, array $over = [], $expires = null)
{
    $order = order();
    $session = session_for($order, 1249, $expires);
    $claims = claims_for($order, $session, $over);
    $change($order);
    $answer = PayLink::complete($claims, $session);
    return ['order' => fresh($order), 'claims' => $claims, 'session' => $session, 'answer' => $answer];
}

function product_to_ship($stock)
{
    $product = new WC_Product_Simple();
    $product->set_props(['name' => 'Book', 'regular_price' => '12.49', 'manage_stock' => true, 'stock_quantity' => $stock, 'status' => 'publish']);
    $product->save();
    return $product;
}
